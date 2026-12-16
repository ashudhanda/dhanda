// Dhanda upgrade tests — node --test se chalao:  npm test
// Koi network, koi key, koi Azure nahi — fetch stub hai, HOME temp hai.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createEmptyMemory, loadProjectMemory, saveProjectMemory, addFact,
  recordTurn, recordScreenshot, updateTaskFromMessage, extractFromUserMessage,
  buildMemoryBlock, formatMemory, memoryFilePath,
} from '../lib/memory.js';
import {
  readClipboardImage, parseClipboardOutput, isNewClipboardImage, buildImageMessageContent, stripImagesFromMessages,
  enqueueScreenshot, MAX_PENDING_SCREENSHOTS, captureFullScreenImage, buildScreenshotScript, isScreenshotSupported,
} from '../lib/clipboard.js';
import {
  loadChatHistory, saveChatHistory, clearChatHistory, sanitizeHistory, chatHistoryFilePath, MAX_HISTORY_MESSAGES,
} from '../lib/chat-history.js';
import { buildProviders, chat, messageHasImage, getVisionModels, keysFor, normalizeUserId } from '../lib/providers.js';

const execFileAsync = promisify(execFile);
const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dhanda-test-home-'));
const tempCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dhanda-test-proj-'));

// ---- 1. Context memory ----

test('memory save/load round-trip: task, facts, files aur turns wapas milte hain', () => {
  const home = tempHome();
  const cwd = tempCwd();
  let memory = createEmptyMemory(cwd);
  memory = updateTaskFromMessage(memory, 'fix the login bug in server.js');
  memory = addFact(memory, 'DHT22 D2 par hai');
  memory = recordTurn(memory, 'fix the login bug', 'fixed it');
  assert.equal(saveProjectMemory(memory, home), true);
  assert.equal(fs.existsSync(memoryFilePath(cwd, home)), true);
  const loaded = loadProjectMemory(cwd, home);
  assert.equal(loaded.task, 'fix the login bug in server.js');
  assert.deepEqual(loaded.facts, ['DHT22 D2 par hai']);
  assert.equal(loaded.recentTurns.length, 1);
  assert.equal(loaded.recentTurns[0].user, 'fix the login bug');
});

test('memory: alag project ka cwd alag file banata hai', () => {
  const home = tempHome();
  const fileA = memoryFilePath('/tmp/proj-a', home);
  const fileB = memoryFilePath('/tmp/proj-b', home);
  assert.notEqual(fileA, fileB);
  assert.equal(loadProjectMemory('/tmp/proj-a', home).projectName, 'proj-a');
});

test('memory: caps — 15 facts me se sirf last 10, 10 turns me se last 6', () => {
  let memory = createEmptyMemory('/tmp/proj-cap');
  for (let i = 0; i < 15; i++) memory = addFact(memory, `fact ${i}`);
  assert.equal(memory.facts.length, 10);
  assert.equal(memory.facts[0], 'fact 5');
  for (let i = 0; i < 10; i++) memory = recordTurn(memory, `q${i}`, `a${i}`);
  assert.equal(memory.recentTurns.length, 6);
  assert.equal(memory.recentTurns[0].user, 'q4');
  let shots = memory;
  for (let i = 0; i < 5; i++) shots = recordScreenshot(shots, `shot ${i}`);
  assert.equal(shots.screenshots.length, 3);
  assert.equal(shots.screenshots[0].summary, 'shot 2');
});

test('memory: "hi" task nahi banta, "fix ..." task banta hai', () => {
  const empty = createEmptyMemory('/tmp/proj-task');
  assert.equal(updateTaskFromMessage(empty, 'hi').task, '');
  assert.equal(updateTaskFromMessage(empty, 'fix the login bug').task, 'fix the login bug');
  assert.equal(updateTaskFromMessage(empty, 'working on mushroom chamber dashboard').task, 'mushroom chamber dashboard');
});

test('memory: "remember that ..." se fact, "TODO: ..." se todo', () => {
  let memory = createEmptyMemory('/tmp/proj-extract');
  memory = extractFromUserMessage(memory, 'remember that gas threshold is 500\nTODO: test the buzzer');
  assert.deepEqual(memory.facts, ['gas threshold is 500']);
  assert.deepEqual(memory.todos, ['test the buzzer']);
});

test('memory: khaali memory ka block khaali, bhari memory ka block chhota', () => {
  assert.equal(buildMemoryBlock(createEmptyMemory('/tmp/proj-empty')), '');
  let memory = createEmptyMemory('/tmp/proj-full');
  memory = updateTaskFromMessage(memory, 'fix the login bug');
  memory = addFact(memory, 'DHT22 D2 par hai');
  const block = buildMemoryBlock(memory);
  assert.match(block, /fix the login bug/);
  assert.match(block, /DHT22 D2 par hai/);
  assert.ok(block.length < 2000, 'context block 2000 chars se chhota hona chahiye');
  assert.match(formatMemory(memory), /Project: proj-full/);
});

// ---- 2. Clipboard ----

test('clipboard: Linux par readClipboardImage null deta hai, crash nahi karta', async () => {
  if (process.platform === 'win32') return; // Windows par asli clipboard test manual hai
  assert.equal(await readClipboardImage(), null);
});

test('clipboard: parseClipboardOutput — valid JSON ok, kharab output null', () => {
  const parsed = parseClipboardOutput('{"path":"C:\\\\temp\\\\x.jpg","bytes":123}');
  assert.equal(parsed.path, 'C:\\temp\\x.jpg');
  assert.equal(parsed.bytes, 123);
  assert.equal(parseClipboardOutput(''), null);
  assert.equal(parseClipboardOutput('not json'), null);
});

test('clipboard: naya hash hi naya mana jata hai', () => {
  assert.equal(isNewClipboardImage('abc', null), true);
  assert.equal(isNewClipboardImage('abc', 'abc'), false);
  assert.equal(isNewClipboardImage('', 'abc'), false);
});

test('clipboard: image message content OpenAI format me banta hai', () => {
  const content = buildImageMessageContent('ye error kya hai?', { dataUrl: 'data:image/jpeg;base64,xxx' });
  assert.equal(content[0].type, 'text');
  assert.equal(content[1].type, 'image_url');
  assert.equal(content[1].image_url.url, 'data:image/jpeg;base64,xxx');
  assert.equal(messageHasImage([{ role: 'user', content }]), true);
  assert.equal(messageHasImage([{ role: 'user', content: 'plain text' }]), false);
});

test('clipboard: stripImagesFromMessages image hatata hai, text bachata hai', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: buildImageMessageContent('ye error kya hai?', { dataUrl: 'data:image/jpeg;base64,xxx' }) },
    { role: 'assistant', content: 'fixed' },
  ];
  const stripped = stripImagesFromMessages(messages);
  assert.equal(stripped[0].content, 'sys');
  assert.equal(typeof stripped[1].content, 'string');
  assert.match(stripped[1].content, /ye error kya hai\?/);
  assert.match(stripped[1].content, /not re-sent/);
  assert.doesNotMatch(JSON.stringify(stripped), /base64,xxx/);
  assert.equal(stripped[2].content, 'fixed');
});

// ---- 3. Vision routing (fetch stub) ----

function stubFetch() {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(String(opts.body || '{}'));
    calls.push({ url, model: body.model });
    return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'seen it' } }] }) };
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

const visionEnv = {
  META_KEYS: 'meta-key',
  META_MODELS: 'muse-spark-1.3',
  GEMINI_KEYS: 'gemini-key',
  GEMINI_MODELS: 'gemini-3.8-flash,gemini-3.1-pro-preview',
  OPENROUTER_KEYS: 'or-key',
  OPENROUTER_MODELS: 'google/gemma-4-31b-it:free',
};

test('vision: image message auto mode me sirf vision model ko jata hai', async () => {
  const { calls, restore } = stubFetch();
  try {
    const providers = buildProviders(visionEnv);
    const imageMsg = [{ role: 'user', content: buildImageMessageContent('ye kya hai?', { dataUrl: 'data:image/jpeg;base64,xxx' }) }];
    const out = await chat(providers, 'auto', imageMsg, [], null, { allowedIds: null, isAdmin: true });
    assert.equal(out.provider, 'gemini');
    assert.equal(out.model, 'gemini-3.8-flash');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'gemini-3.8-flash');
  } finally { restore(); }
});

test('vision: text-only flow waisa hi hai — pehla provider (meta) try hota hai', async () => {
  const { calls, restore } = stubFetch();
  try {
    const providers = buildProviders(visionEnv);
    const out = await chat(providers, 'auto', [{ role: 'user', content: 'hello' }], [], null, { allowedIds: null, isAdmin: true });
    assert.equal(out.provider, 'meta');
    assert.equal(out.model, 'muse-spark-1.3');
    assert.equal(calls[0].model, 'muse-spark-1.3');
  } finally { restore(); }
});

test('vision: koi vision model configure na ho to saaf error, silent switch nahi', async () => {
  const { restore } = stubFetch();
  try {
    const providers = buildProviders({ MISTRAL_KEYS: 'mistral-key', MISTRAL_MODELS: 'codestral' });
    const imageMsg = [{ role: 'user', content: buildImageMessageContent('ye kya hai?', { dataUrl: 'data:image/jpeg;base64,xxx' }) }];
    await assert.rejects(() => chat(providers, 'auto', imageMsg, [], null, { allowedIds: null, isAdmin: true }), /vision model/i);
  } finally { restore(); }
});

test('vision: specific text-only model + image = saaf error', async () => {
  const { restore } = stubFetch();
  try {
    const providers = buildProviders({ ...visionEnv, MISTRAL_KEYS: 'mistral-key', MISTRAL_MODELS: 'codestral' });
    const imageMsg = [{ role: 'user', content: buildImageMessageContent('ye kya hai?', { dataUrl: 'data:image/jpeg;base64,xxx' }) }];
    await assert.rejects(() => chat(providers, 'codestral', imageMsg, [], null, { allowedIds: null, isAdmin: true }), /image nahi dekh sakta/i);
  } finally { restore(); }
});

test('vision: DHANDA_VISION_MODELS env override karta hai', () => {
  assert.deepEqual(getVisionModels({ DHANDA_VISION_MODELS: 'openrouter/google/gemma-4-31b-it:free' }), ['openrouter/google/gemma-4-31b-it:free']);
  assert.ok(getVisionModels({}).includes('gemini/gemini-3.8-flash'));
  assert.ok(getVisionModels({}).includes('meta/muse-spark-1.3'));
});

// ---- 4. Per-user API keys (admin Azure me set karta hai) ----

function stubFetchAuth() {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(String(opts.body || '{}'));
    calls.push({ url, model: body.model, auth: opts.headers?.Authorization || '' });
    return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'seen it' } }] }) };
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

const perUserEnv = {
  GEMINI_KEYS: 'gemini-shared-key',
  GEMINI_KEYS_ADMIN: 'gemini-admin-key',
  GEMINI_KEYS_ABHISHEK: 'gemini-abhishek-key',
  GEMINI_KEYS_ADARSH: 'gemini-adarsh-key-1,gemini-adarsh-key-2',
  GEMINI_MODELS: 'gemini-3.8-flash',
};

test('per-user keys: buildProviders apni key parse karta hai, ADMIN alag rehta hai', () => {
  const providers = buildProviders(perUserEnv);
  const gemini = providers.find(p => p.id === 'gemini');
  assert.ok(gemini, 'gemini provider hona chahiye');
  assert.deepEqual(gemini.keys, ['gemini-shared-key']);
  assert.deepEqual(gemini.adminKeys, ['gemini-admin-key']);
  assert.deepEqual(gemini.perUserKeys.ABHISHEK, ['gemini-abhishek-key']);
  assert.deepEqual(gemini.perUserKeys.ADARSH, ['gemini-adarsh-key-1', 'gemini-adarsh-key-2']);
  assert.equal(gemini.perUserKeys.ADMIN, undefined, 'ADMIN pool per-user map me nahi aana chahiye');
  assert.equal(normalizeUserId('abhishek'), 'ABHISHEK');
  assert.equal(normalizeUserId('Ashu-1'), 'ASHU_1');
});

test('per-user keys: apni key ho to SIRF wahi use hoti hai, shared kabhi nahi', async () => {
  const { calls, restore } = stubFetchAuth();
  try {
    const providers = buildProviders(perUserEnv);
    const out = await chat(providers, 'gemini-3.8-flash', [{ role: 'user', content: 'hello' }], [], null, { allowedIds: ['gemini'], isAdmin: false, userId: 'abhishek' });
    assert.equal(out.provider, 'gemini');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, 'Bearer gemini-abhishek-key');
  } finally { restore(); }
});

test('per-user keys: dusre person ki key kabhi use nahi hoti', async () => {
  const { calls, restore } = stubFetchAuth();
  try {
    const providers = buildProviders(perUserEnv);
    await chat(providers, 'gemini-3.8-flash', [{ role: 'user', content: 'hello' }], [], null, { allowedIds: ['gemini'], isAdmin: false, userId: 'adarsh' });
    assert.equal(calls[0].auth, 'Bearer gemini-adarsh-key-1');
    assert.doesNotMatch(calls[0].auth, /abhishek|shared|admin/);
  } finally { restore(); }
});

test('per-user keys: apni key na ho to shared pool use hota hai, admin key nahi', async () => {
  const { calls, restore } = stubFetchAuth();
  try {
    const providers = buildProviders(perUserEnv);
    await chat(providers, 'gemini-3.8-flash', [{ role: 'user', content: 'hello' }], [], null, { allowedIds: ['gemini'], isAdmin: false, userId: 'ashish' });
    assert.equal(calls[0].auth, 'Bearer gemini-shared-key');
  } finally { restore(); }
});

test('per-user keys: admin ko admin+shared milta hai, apni key ho to sirf wahi', async () => {
  const providers = buildProviders(perUserEnv);
  const gemini = providers.find(p => p.id === 'gemini');
  assert.deepEqual(keysFor(gemini, 'ashish', true).keys, ['gemini-admin-key', 'gemini-shared-key']);
  assert.deepEqual(keysFor(gemini, 'abhishek', true).keys, ['gemini-abhishek-key']);
  assert.deepEqual(keysFor(gemini, 'ashish', false).keys, ['gemini-shared-key']);
});

test('per-user keys: shared key bilkul na ho, sirf apni key ho, tab bhi provider chalta hai', async () => {
  const { calls, restore } = stubFetchAuth();
  try {
    const providers = buildProviders({ GEMINI_KEYS_ABHISHEK: 'gemini-abhishek-key', GEMINI_MODELS: 'gemini-3.8-flash' });
    assert.ok(providers.find(p => p.id === 'gemini'), 'sirf apni key par provider gayab nahi hona chahiye');
    await chat(providers, 'gemini-3.8-flash', [{ role: 'user', content: 'hello' }], [], null, { allowedIds: ['gemini'], isAdmin: false, userId: 'abhishek' });
    assert.equal(calls[0].auth, 'Bearer gemini-abhishek-key');
  } finally { restore(); }
});

test('per-user keys: vision (screenshot) bhi apni key se jata hai', async () => {
  const { calls, restore } = stubFetchAuth();
  try {
    const providers = buildProviders(perUserEnv);
    const imageMsg = [{ role: 'user', content: buildImageMessageContent('ye kya hai?', { dataUrl: 'data:image/jpeg;base64,xxx' }) }];
    const out = await chat(providers, 'auto', imageMsg, [], null, { allowedIds: ['gemini'], isAdmin: false, userId: 'abhishek' });
    assert.equal(out.provider, 'gemini');
    assert.equal(calls[0].auth, 'Bearer gemini-abhishek-key');
  } finally { restore(); }
});

// ---- 5. Multi-screenshot (lagatar 4 screenshot ek saath) ----

const shot = (n) => ({ hash: `hash-${n}`, dataUrl: `data:image/jpeg;base64,shot${n}` });

test('multi-screenshot: queue me lagatar 4 judte hain, wahi image dobara nahi', () => {
  let queue = [];
  for (const n of [1, 2, 3, 4]) {
    const r = enqueueScreenshot(queue, shot(n));
    assert.equal(r.added, true);
    queue = r.queue;
  }
  assert.equal(queue.length, 4);
  assert.deepEqual(queue.map(s => s.hash), ['hash-1', 'hash-2', 'hash-3', 'hash-4']);
  const dup = enqueueScreenshot(queue, shot(4));
  assert.equal(dup.added, false);
  assert.equal(dup.queue.length, 4);
});

test('multi-screenshot: queue cap se zyada nahi badhti', () => {
  let queue = [];
  for (let n = 1; n <= MAX_PENDING_SCREENSHOTS; n++) queue = enqueueScreenshot(queue, shot(n)).queue;
  const extra = enqueueScreenshot(queue, shot(99));
  assert.equal(extra.added, false);
  assert.equal(extra.full, true);
  assert.equal(extra.queue.length, MAX_PENDING_SCREENSHOTS);
  assert.ok(MAX_PENDING_SCREENSHOTS >= 4, 'kam se kam 4 screenshot ek saath attach hone chahiye');
});

test('multi-screenshot: 4 images ek message me order ke saath attach hoti hain', () => {
  const content = buildImageMessageContent('ye chaaron error dekho', [shot(1), shot(2), shot(3), shot(4)]);
  const images = content.filter(p => p.type === 'image_url');
  assert.equal(images.length, 4);
  assert.deepEqual(images.map(p => p.image_url.url), [shot(1).dataUrl, shot(2).dataUrl, shot(3).dataUrl, shot(4).dataUrl]);
  assert.match(content[0].text, /ye chaaron error dekho/);
  assert.match(content[0].text, /4 screenshots attached below, in order/);
  assert.equal(messageHasImage([{ role: 'user', content }]), true);
  // Ek screenshot wala purana format waisa hi rehta hai.
  const single = buildImageMessageContent('ye kya hai?', shot(1));
  assert.equal(single.length, 2);
  assert.equal(single[1].type, 'image_url');
});

test('multi-screenshot: history strip me count rehta hai, images dobara nahi jati', () => {
  const content = buildImageMessageContent('ye chaaron dekho', [shot(1), shot(2), shot(3), shot(4)]);
  const stripped = stripImagesFromMessages([{ role: 'user', content }]);
  assert.equal(typeof stripped[0].content, 'string');
  assert.match(stripped[0].content, /4 screenshots were attached/);
  assert.doesNotMatch(stripped[0].content, /base64,shot/);
});

test('multi-screenshot: 4 images wali request sirf vision model ko jati hai, text-only ko kabhi nahi', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(String(opts.body || '{}'));
    const imageCount = body.messages.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url').length : 0), 0);
    calls.push({ url, model: body.model, imageCount });
    return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'sab dekha' } }] }) };
  };
  try {
    const providers = buildProviders(visionEnv);
    const content = buildImageMessageContent('ye chaaron error dekho', [shot(1), shot(2), shot(3), shot(4)]);
    const out = await chat(providers, 'auto', [{ role: 'user', content }], [], null, { allowedIds: null, isAdmin: true });
    assert.equal(out.provider, 'gemini', 'screenshot ho to vision provider hi aana chahiye, meta/text-only nahi');
    assert.equal(out.model, 'gemini-3.8-flash');
    assert.equal(calls.length, 1, 'ek hi fast vision call honi chahiye, text models par try nahi');
    assert.equal(calls[0].imageCount, 4, 'chaaron images ek hi request me jani chahiye');
  } finally { globalThis.fetch = originalFetch; }
});

// ---- 6. CLI still works ----

test('CLI: --help me naye commands dikhte hain aur purane bhi hain', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { stdout } = await execFileAsync(process.execPath, ['bin/agent.js', '--help'], { cwd: repoRoot });
  const out = String(stdout || '');
  for (const cmd of ['/memory', '/remember', '/skipshot', '/ss', '/read', '/model', '/provider', '/clear', '/logout']) {
    assert.match(out, new RegExp(cmd.replace('/', '\\/')), `${cmd} --help me hona chahiye`);
  }
});

// ---- 7. Chat persistence (terminal band ho to bhi chat yaad rahe) ----

test('chat history: save/load round-trip — puri chat wapas milti hai', () => {
  const home = tempHome();
  const cwd = tempCwd();
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'mushroom chamber ka code samjhao' },
    { role: 'assistant', content: 'UNO sensors padhta hai, ESP cloud bhejta hai' },
    { role: 'user', content: 'buzzer kab bajta hai?' },
    { role: 'assistant', content: 'gas 500 se upar ho to' },
  ];
  assert.equal(saveChatHistory(cwd, messages, home), true);
  assert.equal(fs.existsSync(chatHistoryFilePath(cwd, home)), true);
  const loaded = loadChatHistory(cwd, home);
  assert.equal(loaded.length, 4, 'system message save nahi hota, baaki sab rehta hai');
  assert.equal(loaded[0].content, 'mushroom chamber ka code samjhao');
  assert.equal(loaded[3].content, 'gas 500 se upar ho to');
});

test('chat history: screenshots save nahi hoti, sirf note rehta hai', () => {
  const home = tempHome();
  const cwd = tempCwd();
  const messages = [
    { role: 'user', content: buildImageMessageContent('ye error dekho', { dataUrl: 'data:image/jpeg;base64,SECRETIMG' }) },
    { role: 'assistant', content: 'error ye hai' },
  ];
  saveChatHistory(cwd, messages, home);
  const raw = fs.readFileSync(chatHistoryFilePath(cwd, home), 'utf8');
  assert.doesNotMatch(raw, /SECRETIMG/, 'image data disk par save nahi hona chahiye');
  const loaded = loadChatHistory(cwd, home);
  assert.match(loaded[0].content, /ye error dekho/);
  assert.match(loaded[0].content, /not re-sent/);
});

test('chat history: alag directory ki alag chat, /clear se saaf', () => {
  const home = tempHome();
  const cwdA = tempCwd();
  const cwdB = tempCwd();
  saveChatHistory(cwdA, [{ role: 'user', content: 'project A ki baat' }], home);
  assert.equal(loadChatHistory(cwdA, home).length, 1);
  assert.equal(loadChatHistory(cwdB, home).length, 0, 'dusre project ki chat mix nahi honi chahiye');
  assert.equal(clearChatHistory(cwdA, home), true);
  assert.equal(loadChatHistory(cwdA, home).length, 0);
});

test('chat history: cap lagta hai aur history user message se shuru hoti hai', () => {
  const many = [];
  for (let i = 0; i < MAX_HISTORY_MESSAGES + 40; i++) {
    many.push({ role: i % 2 ? 'assistant' : 'user', content: `msg ${i}` });
  }
  const clean = sanitizeHistory(many);
  assert.ok(clean.length <= MAX_HISTORY_MESSAGES);
  assert.equal(clean[0].role, 'user', 'orphan assistant/tool message se shuruaat nahi honi chahiye');
  const orphan = sanitizeHistory([
    { role: 'tool', tool_call_id: 'x', content: 'orphan tool output' },
    { role: 'user', content: 'asli sawaal' },
  ]);
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0].content, 'asli sawaal');
});

test('chat history: kharab/missing file par khaali history, crash nahi', () => {
  const home = tempHome();
  const cwd = tempCwd();
  assert.deepEqual(loadChatHistory(cwd, home), []);
  fs.mkdirSync(path.dirname(chatHistoryFilePath(cwd, home)), { recursive: true });
  fs.writeFileSync(chatHistoryFilePath(cwd, home), 'not json {{{');
  assert.deepEqual(loadChatHistory(cwd, home), []);
});

// ---- 8. /ss full screen screenshot ----

test('/ss: screenshot script pura screen (VirtualScreen) capture karta hai', () => {
  const script = buildScreenshotScript();
  assert.match(script, /VirtualScreen/, 'saare monitors ka pura screen aana chahiye');
  assert.match(script, /CopyFromScreen/);
  assert.match(script, /image\/jpeg/, 'JPEG me save hona chahiye taaki size limit me rahe');
});

test('/ss: non-Windows par capture null deta hai, crash nahi karta', async () => {
  if (process.platform === 'win32') return; // Windows par asli capture manual test hai
  assert.equal(isScreenshotSupported(), false);
  assert.equal(await captureFullScreenImage(), null);
});
