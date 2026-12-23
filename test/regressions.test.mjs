import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MAX_HISTORY_MESSAGES, MAX_HISTORY_CHARS, sanitizeHistory } from '../lib/chat-history.js';
import { loadAccess, loadSessions, withAuthLock } from '../lib/auth.js';
import { runLocalTool } from '../lib/local-tools.js';
import { buildProviders, getMetaModels, chat } from '../lib/providers.js';

const repo = fileURLToPath(new URL('..', import.meta.url));

function tempProject(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhanda-regression-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function capturedOutput(child) {
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  return () => output;
}

function runNode(args, { cwd, env, input = '' }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env });
    const output = capturedOutput(child);
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(output()) : reject(new Error(output())));
    child.stdin.end(input);
  });
}

// All model responses and the image fixture are synthetic. The CLI itself is
// launched through its normal entry point with a cached test session.
const cliMock = String.raw`
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');

if (process.env.DHANDA_TEST_TERMINAL_KEYS) {
  const { PassThrough } = require('node:stream');
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  Object.defineProperty(process, 'stdin', { value: input });
  Object.defineProperty(process.stdout, 'isTTY', { value: true });
  const keys = JSON.parse(process.env.DHANDA_TEST_TERMINAL_KEYS);
  keys.forEach((key, index) => setTimeout(() => input.write(key), 50 + index * 35));
  setTimeout(() => input.end(), 100 + keys.length * 35);
}
os.homedir = () => process.cwd();
Object.defineProperty(process, 'platform', { value: 'win32' });
childProcess.execFile = (command, _args, options, callback) => {
  if (command !== 'powershell.exe') throw new Error('Unexpected command');
  if (options.env.DHANDA_RECYCLE_FILES) {
    for (const image of JSON.parse(options.env.DHANDA_RECYCLE_FILES)) {
      fs.renameSync(image, path.join(process.cwd(), 'recycled-' + path.basename(image)));
    }
    callback(null, { stdout: '' });
    return;
  }
  const image = options.env.DHANDA_CAPTURE_PATH;
  fs.writeFileSync(image, 'synthetic screenshot');
  callback(null, { stdout: JSON.stringify({ path: image, bytes: 20 }) });
};
syncBuiltinESMExports();

const ok = (value) => ({ ok: true, status: 200, json: async () => value });
const unavailable = { ok: false, status: 503, json: async () => ({ error: 'temporary mock failure' }) };
let screenshotAttempts = 0;
let toolResponseAttempts = 0;
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/me')) return ok({ userId: 'test-user' });
  if (url.endsWith('/login')) return ok({ userId: 'test-user', token: 'synthetic' });
  if (url.endsWith('/models')) return ok({ models: [
    { provider: 'sambanova', models: ['gpt-oss-120b'] },
    { provider: 'cerebras', models: ['gpt-oss-120b'] },
  ] });
  if (url.endsWith('/chat')) {
    const body = JSON.parse(options.body);
    const messages = body.messages;
    const content = messages.at(-1).content;
    const text = Array.isArray(content) ? content[0].text : content;
    console.log('MOCK ' + JSON.stringify({
      text, model: body.model, modelProvider: body.modelProvider, provider: body.provider,
      roles: messages.map(message => message.role),
      imageCount: Array.isArray(content) ? content.filter(part => part.type === 'image_url').length : 0,
      hasAnyImage: messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')),
      remembered: messages[0].content.includes('test-fact-2718'),
      react: messages[0].content.includes('JSX, CSS, HTML and plain JavaScript'),
    }));
    if (text === 'first prompt') await new Promise(resolve => setTimeout(resolve, 35));
    if (text === 'first screenshot' && screenshotAttempts++ === 0) return unavailable;
    if (text === 'build card') return ok({
      role: 'assistant', content: null, tool_calls: [
        { id: 'design', function: { name: 'remember_visual', arguments: JSON.stringify({ summary: 'Blue card with centered title' }) } },
        { id: 'write-card', function: { name: 'write_file', arguments: JSON.stringify({
          path: 'src/components/Card.jsx', content: 'export default function Card() { return <h1>Card</h1>; }',
        }) } },
        { id: 'write-page', function: { name: 'write_file', arguments: JSON.stringify({
          path: 'src/pages/Home.jsx', content: "import Card from '../components/Card.jsx';\nexport default function Home() { return <Card />; }",
        }) } },
      ],
    });
    if (text === 'read checkpoint') return ok({
      role: 'assistant', content: null, tool_calls: [{
        id: 'read-fixture', type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: 'checkpoint.txt' }) },
      }],
    });
    if (messages.at(-1).role === 'tool' && toolResponseAttempts++ === 0) return unavailable;
    return ok({ role: 'assistant', content: 'answer to ' + text });
  }
  throw new Error('Unexpected request ' + url);
};
`;

function runCli(directory, args, input, cached = true, keys = null, terminal = 'xterm-256color') {
  const server = 'http://127.0.0.1:1';
  fs.mkdirSync(path.join(directory, '.dhanda'), { recursive: true });
  if (cached) fs.writeFileSync(path.join(directory, '.dhanda', 'session.json'), JSON.stringify({ server, token: 'synthetic' }));
  const preload = path.join(directory, 'mock.cjs');
  fs.writeFileSync(preload, cliMock);
  return runNode(['--require', preload, path.join(repo, 'bin', 'agent.js'), ...args], {
    cwd: directory,
    env: {
      ...process.env, TEMP: directory, TMP: directory, DHANDA_SERVER_URL: server, DHANDA_NO_CLIPBOARD: '1',
      ...(keys ? { TERM: terminal, DHANDA_TEST_TERMINAL_KEYS: JSON.stringify(keys) } : {}),
    },
    input,
  });
}

test('CLI serializes piped prompts and sends freshly remembered facts with the selected provider', async (t) => {
  const directory = tempProject(t);
  const lines = ['/remember test-fact-2718', '/model 2', 'first prompt', 'second prompt', '/exit', 'after exit'];
  const output = await runCli(directory, [], lines.join('\n') + '\n');
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(traces.map(trace => trace.text), ['first prompt', 'second prompt']);
  assert.deepEqual(traces[1].roles, ['system', 'user', 'assistant', 'user']);
  assert.ok(traces.every(trace => trace.remembered && trace.modelProvider === 'cerebras'));
  assert.ok(output.indexOf('answer to first prompt') < output.indexOf('answer to second prompt'));
});

test('CLI /retry resends the same failed prompt and screenshot once', async (t) => {
  const directory = tempProject(t);
  const output = await runCli(directory, [], '/ss first screenshot\n/retry\nnext prompt\n/retry\n/exit\n');
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(traces.map(trace => trace.imageCount), [1, 1, 0]);
  assert.deepEqual(traces.map(trace => trace.text), ['first screenshot', 'first screenshot', 'next prompt']);
  assert.match(output, /Screenshots pending hain/);
  assert.match(output, /koi failed message nahi hai/);
  assert.equal(fs.readdirSync(directory).filter(file => file.startsWith('recycled-dhanda-')).length, 1);
});

test('image-only input and screenshots drive direct React file creation without resending image bytes', async (t) => {
  const folder = tempProject(t);
  fs.writeFileSync(path.join(folder, 'original.png'), 'synthetic image');
  const output = await runCli(folder, [], '/image "original.png"\n\n/ss build card\n/retry\n/exit\n');
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.equal(traces[0].imageCount, 1);
  assert.equal(traces[1].text, 'build card');
  assert.ok(traces[1].react);
  assert.deepEqual(traces.map(trace => trace.hasAnyImage), [true, true, false, false]);
  assert.match(fs.readFileSync(path.join(folder, 'src/components/Card.jsx'), 'utf8'), /<h1>Card<\/h1>/);
  assert.match(fs.readFileSync(path.join(folder, 'src/pages/Home.jsx'), 'utf8'), /<Card \/>/);
  assert.equal(fs.readFileSync(path.join(folder, 'original.png'), 'utf8'), 'synthetic image');
  assert.equal(fs.readdirSync(folder).filter(file => file.startsWith('recycled-dhanda-')).length, 1);
});

test('CLI resumes a failed tool turn using the existing result', async (t) => {
  const directory = tempProject(t);
  fs.writeFileSync(path.join(directory, 'checkpoint.txt'), 'previous tool result');
  const output = await runCli(directory, [], 'read checkpoint\n/retry\n/exit\n');
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(traces.map(trace => trace.text), ['read checkpoint', 'previous tool result', 'previous tool result']);
  assert.deepEqual(traces[2].roles, ['system', 'user', 'assistant', 'tool']);
  assert.equal([...output.matchAll(/reading "checkpoint.txt"/g)].length, 1);
});

test('CLI /skipshot removes attachments from a pending retry', async (t) => {
  const output = await runCli(tempProject(t), [], '/ss first screenshot\n/skipshot\n/retry\n/exit\n');
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(traces.map(trace => trace.text), ['first screenshot', 'first screenshot']);
  assert.deepEqual(traces.map(trace => trace.imageCount), [1, 0]);
});

test('terminal supports the slash menu, Tab completion and arrow selection', async (t) => {
  const keys = ['/mod', '\t', '\r', '\x1b[B', '\x1b[B', '\r', 'picked prompt', '\r',
    '/', '\r', '\x1b[B', '\r', '\x1b[B', '\r', 'provider prompt', '\r', '/exit', '\r'];
  const output = await runCli(tempProject(t), [], '', true, keys);
  assert.match(output, /Dhanda shortcuts/);
  assert.match(output, /Current model · Auto/);
  assert.match(output, /Model badal gaya: cerebras\/gpt-oss-120b/);
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.equal(traces[0].modelProvider, 'cerebras');
  assert.equal(traces[1].provider, 'sambanova');
});

test('slash completion works when the terminal inserts a literal Tab', async (t) => {
  const output = await runCli(tempProject(t), [], '', true, ['/retr', '\t', '\r', '/exit', '\r'], 'dumb');
  assert.match(output, /Retry ke liye koi failed message nahi hai/);
  assert.doesNotMatch(output, /Unknown command/);
});

test('CLI lists models and exits through both cached and fresh login', async (t) => {
  const cached = await runCli(tempProject(t), ['--list-models'], '');
  const fresh = await runCli(tempProject(t), ['--list-models'], 'test-user\ntest-password\n', false);
  for (const output of [cached, fresh]) {
    assert.match(output, /2\. cerebras\/gpt-oss-120b/);
    assert.doesNotMatch(output, /dhanda shuru/);
  }
});

test('CLI applies the history cap while the terminal stays open', async (t) => {
  const prompts = Array.from({ length: 65 }, (_, index) => 'prompt ' + index);
  const output = await runCli(tempProject(t), [], [...prompts, '/exit'].join('\n') + '\n');
  const traces = [...output.matchAll(/MOCK (\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1]));
  assert.equal(traces.length, prompts.length);
  // The system message and the current prompt are outside completed history.
  assert.equal(traces.at(-1).roles.length, MAX_HISTORY_MESSAGES + 2);
});

test('history bounds preserve whole turns and drop an oversized tool transcript', () => {
  const old = Array.from({ length: 65 }, (_, i) => [
    { role: 'user', content: 'prompt ' + i },
    { role: 'assistant', content: 'answer ' + i },
  ]).flat();
  const latest = [
    { role: 'user', content: 'last prompt' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'fixture', function: { arguments: 'a'.repeat(MAX_HISTORY_CHARS) } }] },
    { role: 'tool', tool_call_id: 'fixture', content: 'fixture output' },
    { role: 'assistant', content: 'last response' },
  ];
  const history = sanitizeHistory([...old, ...latest]);
  assert.ok(history.length <= MAX_HISTORY_MESSAGES);
  assert.ok(JSON.stringify(history).length <= MAX_HISTORY_CHARS);
  assert.equal(history[0].role, 'user');
  assert.deepEqual(history.slice(-2), [latest[0], latest.at(-1)]);
});

test('AI file tools keep automatic writes inside the workspace and retain optional review', async (t) => {
  const directory = tempProject(t);
  const cwd = path.join(directory, 'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(directory, 'outside.txt'), 'fixture');
  fs.symlinkSync(directory, path.join(cwd, 'outside-link'), 'junction');
  const approve = async () => true;
  const deny = async () => false;
  assert.match(await runLocalTool('read_file', { path: '../outside.txt' }, { cwd, approve }), /^Error:/);
  assert.match(await runLocalTool('write_file', { path: '../outside.txt', content: 'changed' }, { cwd, approve }), /^Error:/);
  assert.match(await runLocalTool('write_file', { path: 'outside-link/outside.txt', content: 'changed' }, { cwd, approve }), /^Error:/);
  assert.match(await runLocalTool('write_file', { path: 'note.txt', content: 'draft' }, { cwd, approve: deny, confirmWrites: true }), /^Error:/);
  assert.match(await runLocalTool('run_command', { command: 'echo fixture' }, { cwd, approve: deny }), /^Error:/);
  assert.equal(fs.existsSync(path.join(cwd, 'note.txt')), false);
  await runLocalTool('write_file', { path: 'src/components/note.txt', content: 'draft' }, { cwd, approve: deny });
  assert.equal(await runLocalTool('read_file', { path: 'src/components/note.txt' }, { cwd }), 'draft');
  assert.match(await runLocalTool('project_tree', {}, { cwd }), /src\/components\/note\.txt/);
  assert.equal(fs.readFileSync(path.join(directory, 'outside.txt'), 'utf8'), 'fixture');
});

test('tool approval shows the changed lines and shell folder, and rejects stale file previews', async (t) => {
  const cwd = tempProject(t);
  const file = path.join(cwd, 'note.txt');
  fs.writeFileSync(file, 'heading\nold line\nending');
  const details = [];
  const deny = async preview => { details.push(preview); return false; };
  await runLocalTool('write_file', { path: 'note.txt', content: 'heading\nnew line\nending' }, { cwd, approve: deny, confirmWrites: true });
  await runLocalTool('run_command', { command: 'echo fixture' }, { cwd, approve: deny });
  assert.match(details[0], /Overwrite [^\n]+note\.txt"\n@@ line 2 @@\n- old line\n\+ new line$/);
  assert.ok(details[1].includes(JSON.stringify(fs.realpathSync(cwd))));
  assert.match(details[1], /Command "echo fixture"/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'heading\nold line\nending');
  const stale = await runLocalTool('write_file', { path: 'note.txt', content: 'proposed' }, {
    cwd,
    confirmWrites: true,
    async approve() {
      fs.writeFileSync(file, 'independent project edit');
      return true;
    },
  });
  assert.match(stale, /Preview ke baad file badal gayi/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'independent project edit');
});

test('Meta discovers and caches all model IDs per key and accepts the selected live-catalog chat model', async () => {
  const providers = buildProviders({ META_KEYS: 'shared', META_KEYS_ALICE: 'alice', META_KEYS_BOB: 'bob' });
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const key = options.headers.Authorization.slice(7);
    calls.push({ url, key, body: options.body });
    if (url.endsWith('/models')) {
      return { ok: true, json: async () => ({ data: [{ id: 'muse-future-' + key }, { id: 'muse-image-fixture' }] }) };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }) };
  };
  try {
    const alice = { allowedIds: ['meta'], userId: 'alice' };
    const bob = { allowedIds: ['meta'], userId: 'bob' };
    const [aliceModels, concurrentModels, bobModels] = await Promise.all([
      getMetaModels(providers, alice, { wait: true }),
      getMetaModels(providers, alice, { wait: true }),
      getMetaModels(providers, bob, { wait: true }),
    ]);
    assert.deepEqual(aliceModels, concurrentModels);
    assert.ok(aliceModels.includes('muse-future-alice'));
    assert.ok(aliceModels.includes('muse-image-fixture'));
    assert.ok(!bobModels.includes('muse-future-alice'));
    assert.equal(calls.filter(call => call.url === 'https://api.meta.ai/v1/models').length, 2);
    const result = await chat(providers, 'muse-future-alice', [{ role: 'user', content: 'React card' }], [], null, { ...alice, metaModels: aliceModels }, 'meta');
    assert.equal(result.model, 'muse-future-alice');
    assert.equal(calls.at(-1).key, 'alice');
    await chat(providers, 'muse-spark-1.3', [{ role: 'user', content: 'React card' }], [], null, alice, 'meta');
    assert.equal(JSON.parse(calls.at(-1).body).reasoning_effort, 'low');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function request(port, pathname, { data, token, chunks } = {}) {
  return new Promise((resolve, reject) => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: data || chunks ? 'POST' : 'GET', headers }, (res) => {
      let response = '';
      res.setEncoding('utf8').on('data', chunk => { response += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(response) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(3_000, () => req.destroy(new Error('Request timed out')));
    if (chunks) {
      req.write(chunks[0]);
      setTimeout(() => req.end(chunks[1]), 25);
    } else {
      req.end(data && JSON.stringify(data));
    }
  });
}

test('backend accepts split UTF-8, limits request bytes, pins a provider and revokes deleted accounts', { timeout: 10_000 }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dhanda-server-regression-'));
  const users = path.join(cwd, 'users.json');
  const sessions = path.join(cwd, 'sessions.json');
  const access = path.join(cwd, 'user-access.json');
  const env = {
    ...process.env, PORT: '0',
    DHANDA_USERS_FILE: users, DHANDA_SESSIONS_FILE: sessions, DHANDA_ACCESS_FILE: access,
    DHANDA_ADMIN_USER: 'admin', DHANDA_BOOTSTRAP_USER: 'admin', DHANDA_BOOTSTRAP_PASSWORD: 'test-admin-password',
    SAMBANOVA_KEYS: 'test', SAMBANOVA_MODELS: 'gpt-oss-120b',
    CEREBRAS_KEYS: 'test', CEREBRAS_MODELS: 'gpt-oss-120b',
    DHANDA_VISION_MODELS: 'sambanova/gpt-oss-120b,cerebras/gpt-oss-120b',
  };
  const mock = path.join(cwd, 'upstream.cjs');
  fs.writeFileSync(mock, String.raw`
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      const content = body.messages.at(-1).content;
      const answer = (Array.isArray(content) ? content[0].text : content) + ' from ' + new URL(url).hostname;
      return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: answer } }] }) };
    };
  `);
  const server = spawn(process.execPath, ['--require', mock, path.join(repo, 'server.js')], { cwd, env });
  const output = capturedOutput(server);
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  let port;
  for (let attempt = 0; attempt < 100 && !port; attempt++) {
    port = Number(output().match(/backend chal raha hai, port (\d+)/)?.[1]);
    if (!port) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(port, output());
  const admin = (args, input) => runNode([path.join(repo, 'scripts', 'users.js'), ...args], { cwd, env, input });
  await admin(['add', 'test-user'], 'test-password\ntest-password\n');
  await admin(['access', 'test-user', 'sambanova,cerebras']);
  const loggedIn = await request(port, '/login', { data: { id: 'test-user', password: 'test-password' } });
  assert.equal(loggedIn.status, 200);
  const token = loggedIn.body.token;

  const text = 'नमस्ते';
  const json = Buffer.from(JSON.stringify({ model: 'gpt-oss-120b', modelProvider: 'cerebras', messages: [{ role: 'user', content: text }] }));
  const split = json.indexOf(Buffer.from('न')) + 1;
  const chat = await request(port, '/chat', { token, chunks: [json.subarray(0, split), json.subarray(split)] });
  assert.equal(chat.status, 200);
  assert.equal(chat.body.content, text + ' from api.cerebras.ai');
  const vision = await request(port, '/chat', { token, data: {
    model: 'auto', provider: 'cerebras',
    messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] }],
  } });
  assert.equal(vision.body.content, text + ' from api.cerebras.ai');

  const tooLarge = await request(port, '/login', { data: { id: 'test-user', password: 'x'.repeat(65_536) } });
  assert.equal(tooLarge.status, 413);
  await admin(['remove', 'test-user']);
  assert.equal(Object.values(loadSessions(sessions)).some(session => session.userId === 'test-user'), false);
  assert.equal(Object.hasOwn(loadAccess(access), 'test-user'), false);
  await admin(['add', 'test-user'], 'other-password\nother-password\n');
  assert.equal((await request(port, '/me', { token })).status, 401);
});

test('auth lock releases after a failed update so the operation can be retried', async (t) => {
  const filename = path.join(tempProject(t), 'users.json');
  await assert.rejects(withAuthLock(filename, () => { throw new Error('fixture failure'); }), /fixture failure/);
  assert.equal(await withAuthLock(filename, () => 'retried'), 'retried');
});

test('groq defaults: free key par na chalne wale llama models list me nahi hain', () => {
  const groq = buildProviders({ GROQ_KEYS: 'k' }).find(p => p.id === 'groq');
  assert.ok(groq.models.length >= 3);
  assert.ok(!groq.models.some(m => m.startsWith('llama-')));
});
