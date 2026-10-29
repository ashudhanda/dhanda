#!/usr/bin/env node
// dhanda CLI — PC par chalta hai, keys nahi rakhta, sirf server se baat karta hai.
// Zero-config: `npm install -g dhanda` ke baad bas `dhanda` likho.
// Pehli baar ID + password poochha jayega (jo admin ne diya ho), phir session save ho jayega.
// Login ek state machine se hota hai (question() nahi) taaki fast/piped input bhi na khoye.
// Usage: dhanda | dhanda -m <model> | dhanda --list-models | dhanda --logout
// Chat me shortcuts: /model, /models, /help, /clear, /logout, /exit

import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_SERVER_URL } from '../lib/defaults.js';
import { randomQuote, formatQuote, listCategories, quotesIn } from '../lib/quotes.js';

const execAsync = promisify(exec);

// Env var mile to wahi jeetta hai, warna package ka baked default server chalta hai.
const SERVER = (process.env.DHANDA_SERVER_URL || DEFAULT_SERVER_URL || 'http://localhost:3000').replace(/\/+$/, '');
const SESSION_FILE = path.join(os.homedir(), '.dhanda', 'session.json');

const args = process.argv.slice(2);
function argVal(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

const HELP_TEXT = `dhanda — personal terminal coding agent
Usage:
  dhanda                 chat kholo (default model: auto = pehla available provider)
  dhanda -m <model>      specific model se chat
  dhanda --list-models   available models dekho
  dhanda --logout        is PC se logout karo
Chat me shortcuts:
  /model <name|number>   model badlo (bina arg ke list dikhegi)
  /models                available models dekho
  /read <file>           file padho aur usko agle jawab ke liye AI ko do
  /quotes [category]     ek quote dikhao (categories: /quotes list)
  /clear                 chat history saaf karo
  /logout                logout karke band karo
  /help                  ye list dikhao
  /exit                  band karo`;

if (args.includes('--help') || args.includes('-h')) {
  console.log(HELP_TEXT);
  process.exit(0);
}

function loadSession() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    return null;
  }
}
function saveSession(s) {
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(s));
}
function clearSession() {
  try { fs.unlinkSync(SESSION_FILE); } catch { /* pehle se nahi tha */ }
}

if (args.includes('--logout')) {
  clearSession();
  console.log('Logout ho gaya.');
  process.exit(0);
}

// ---- State (handler se pehle init, taaki koi line TDZ me na fase) ----
let TOKEN = null;
let USER_ID = null;
let MODEL = argVal('-m') || argVal('--model') || 'auto';
const SYSTEM_MSG = { role: 'system', content: `Tu ek terminal coding agent hai. Task ke liye tools use kar: file padh, likh, list kar, command chala. Kaam hone par seedha jawab de. Working directory: ${process.cwd()}. IMPORTANT: agar user kisi file ka naam le (jaise excep.java, Counter.java), to bina clarification pooche TURANT read_file tool call kar ke wo file padh, phir usi par kaam kar. Sirf tab poochh kaunsi file chahiye jab user ne koi file ka naam hi nahi liya ho. Tool chalate waqt koi debug line mat chhap.` };
let messages = [SYSTEM_MSG];
let state = 'boot'; // boot | id | password | chat
let pendingId = '';
let queuedLines = [];
let draining = false; // fail ke baad queue drain ho rahi hai (nested drain se bachne ke liye)

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'dhanda> ' });

// Drain ke dauraan /exit se rl band ho sakta hai — band rl par prompt() crash karta hai.
function safePrompt() {
  if (!rl.closed) rl.prompt();
}

// Password type karte waqt screen par nahi dikhta (TTY echo band, prompt + newline khule).
const origWrite = rl._writeToOutput;
function maskOn() {
  rl._writeToOutput = function (str) {
    if (str === 'Password: ') rl.output.write(str);
    else if (str === '\n' || str === '\r\n') rl.output.write('\n');
  };
}
function maskOff() { rl._writeToOutput = origWrite; }

// Tools PC par chalte hain (files to PC ki hain) — sirf AI wali call server par jati hai.
const tools = [
  { type: 'function', function: { name: 'read_file', description: 'File ka content padho', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'File me content likho (nayi ya overwrite)', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'list_files', description: 'Directory ki files dikhao', parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: [] } } },
  { type: 'function', function: { name: 'run_command', description: 'Terminal command chalao', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
];

async function runTool(name, targs) {
  try {
    if (name === 'read_file') return fs.readFileSync(targs.path, 'utf8').slice(0, 8000);
    if (name === 'write_file') { fs.writeFileSync(targs.path, targs.content); return 'likh diya: ' + targs.path; }
    if (name === 'list_files') return fs.readdirSync(targs.dir || '.').join('\n');
    if (name === 'run_command') {
      const { stdout, stderr } = await execAsync(targs.command, { cwd: process.cwd(), timeout: 30000 });
      return (stdout + stderr).slice(0, 8000) || '(koi output nahi)';
    }
    return 'unknown tool';
  } catch (e) { return 'Error: ' + e.message; }
}

async function callServer(msgs) {
  const res = await fetch(SERVER + '/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ messages: msgs, tools, model: MODEL }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Server HTTP ${res.status}`);
  return data;
}

async function fetchModels() {
  const res = await fetch(SERVER + '/models', { headers: { Authorization: `Bearer ${TOKEN}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  const flat = [];
  for (const p of data.models) {
    for (const m of p.models) flat.push({ provider: p.provider, model: m });
  }
  return flat;
}

async function showModels() {
  try {
    const list = await fetchModels();
    if (!list.length) { console.log('Koi model configure nahi hai.'); return list; }
    list.forEach((m, i) => console.log(`  ${i + 1}. ${m.provider}/${m.model}`));
    return list;
  } catch (e) {
    console.log('Models nahi la paya:', e.message);
    return [];
  }
}

// Ek chat line process karo (slash commands + tool loop).
async function processChatLine(line, showPrompt = true) {
  const text = line.trim();

  if (text.startsWith('/')) {
    const [cmd, ...rest] = text.split(' ');
    const arg = rest.join(' ').trim();
    if (cmd === '/exit' || cmd === '/quit') { rl.close(); return; }
    if (cmd === '/logout') { clearSession(); console.log('Logout ho gaya.'); rl.close(); return; }
    if (cmd === '/help') { console.log(HELP_TEXT); }
    else if (cmd === '/clear') { messages = [SYSTEM_MSG]; console.log('Chat clear ho gaya.'); }
    else if (cmd === '/models') { await showModels(); }
    else if (cmd === '/read') {
      if (!arg) { console.log('Usage: /read <file>  (jaise: /read excep.java)'); }
      else {
        try {
          const full = fs.readFileSync(arg, 'utf8');
          const shown = full.slice(0, 8000);
          console.log(`--- ${arg} ---`);
          console.log(shown);
          if (full.length > 8000) console.log('--- (8000 chars tak dikhaya gaya hai) ---');
          else console.log(`--- end of ${arg} ---`);
          messages.push({ role: 'user', content: `File ${arg} ka content:\n${shown}` });
          console.log('File AI ko de di gayi hai. Ab isi file ke baare me sawaal poochho.');
        } catch (e) { console.log('File nahi padh paya:', e.message); }
      }
    }
    else if (cmd === '/quotes' || cmd === '/quote') {
      if (arg === 'list') {
        for (const c of listCategories()) console.log(`  ${c} (${quotesIn(c).length})`);
      } else if (!arg) {
        console.log(formatQuote(randomQuote()));
      } else {
        const q = randomQuote(arg);
        if (!q) console.log(`Category "${arg}" nahi mili. Categories dekhne ke liye: /quotes list`);
        else console.log(formatQuote(q));
      }
    }
    else if (cmd === '/model') {
      const list = await showModels();
      if (!arg) { console.log('Badalne ke liye: /model <name> ya /model <number>'); }
      else {
        let picked = null;
        if (/^\d+$/.test(arg)) picked = list[parseInt(arg, 10) - 1];
        else picked = list.find(m => m.model === arg);
        if (!picked) console.log(`Model "${arg}" nahi mila.`);
        else { MODEL = picked.model; console.log(`Model badal gaya: ${picked.provider}/${picked.model}`); }
      }
    }
    else console.log('Unknown command. /help likho.');
    if (showPrompt) safePrompt();
    return;
  }

  if (text.toLowerCase() === 'exit' || text.toLowerCase() === 'quit') { rl.close(); return; }
  if (!text) { if (showPrompt) safePrompt(); return; }
  messages.push({ role: 'user', content: text });
  try {
    for (let round = 0; round < 10; round++) {
      const msg = await callServer(messages);
      messages.push(msg);
      if (!msg.tool_calls) { console.log('\nAI:', msg.content, '\n'); break; }
      for (const tc of msg.tool_calls) {
        const targs = JSON.parse(tc.function.arguments || '{}');
        if (tc.function.name === 'read_file') console.log(`→ reading ${targs.path}`);
        else if (tc.function.name === 'write_file') console.log(`→ writing ${targs.path}`);
        else if (tc.function.name === 'list_files') console.log(`→ listing ${targs.dir || '.'}`);
        else if (tc.function.name === 'run_command') console.log(`→ running ${String(targs.command || '').slice(0, 80)}`);
        else console.log(`→ ${tc.function.name}`);
        const out = await runTool(tc.function.name, targs);
        messages.push({ role: 'tool', tool_call_id: tc.id, content: String(out) });
      }
      if (round === 9) console.log('\nAI: 10 round ho gaye, ruk raha hoon.\n');
    }
  } catch (e) { console.log('Error:', e.message); }
  if (showPrompt) safePrompt();
}

// Login complete hone par chat shuru karo (boot me aayi lines bhi drain karo).
async function startChat() {
  state = 'chat';
  console.log(`dhanda shuru (user: ${USER_ID}, default model: auto = pehla available provider). Chat me /help likh ke shortcuts dekho. Nikalne ke liye: /exit`);
  console.log(`Working directory: ${process.cwd()}`);
  const queued = queuedLines.splice(0);
  for (const l of queued) await processChatLine(l, false);
  rl.setPrompt('dhanda> ');
  safePrompt();
}

// Login fail par: state wapas 'id', aur 'busy' dauraan aayi lines ko bhi process karo
// (warna fast input me retry lines kho jayengi). Nested fail par outer drain hi sambhalega.
async function drainQueue() {
  const queued = queuedLines.splice(0);
  for (const l of queued) await handleLine(l);
}
async function loginFailed(msg) {
  console.log(msg);
  state = 'id';
  if (!draining) {
    draining = true;
    await drainQueue();
    draining = false;
    if (state === 'id') { rl.setPrompt('ID: '); safePrompt(); }
  }
}

async function doLogin(id, pw) {
  try {
    const res = await fetch(SERVER + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, password: pw }),
    });
    const data = await res.json();
    if (!res.ok) {
      await loginFailed('Login fail: ' + (data.error || `HTTP ${res.status}`));
      return;
    }
    TOKEN = data.token;
    USER_ID = data.userId;
    saveSession({ server: SERVER, token: TOKEN, userId: USER_ID });
    console.log(`Login ho gaya, welcome ${USER_ID}!`);
    if (args.includes('--list-models')) {
      await showModels();
      process.exit(0);
    }
    await startChat();
  } catch (e) {
    await loginFailed('Login me error: ' + e.message);
  }
}

// Line handler — login state machine + chat. Shuru se attached hai, isliye koi line nahi khoti.
async function handleLine(line) {
  if (state === 'boot') { queuedLines.push(line); return; }
  if (state === 'id') {
    pendingId = line.trim();
    if (!pendingId) { rl.setPrompt('ID: '); safePrompt(); return; }
    state = 'password';
    maskOn();
    rl.setPrompt('Password: ');
    safePrompt();
    return;
  }
  if (state === 'password') {
    maskOff();
    const pw = line;
    state = 'busy';
    await doLogin(pendingId, pw);
    return;
  }
  if (state === 'chat') {
    await processChatLine(line);
    return;
  }
  // state 'busy' (login fetch chal raha hai) — line queue me daalo, login ke baad process hogi.
  queuedLines.push(line);
}
rl.on('line', handleLine);

// Startup: saved session try karo, warna ID poochho.
// Note: try sirf /me fetch ko cover karta hai — startChat ki galti login-branch me nahi girni chahiye.
(async () => {
  const session = loadSession();
  let authed = false;
  if (session && session.server === SERVER && session.token) {
    try {
      const me = await fetch(SERVER + '/me', { headers: { Authorization: `Bearer ${session.token}` } });
      if (me.ok) {
        TOKEN = session.token;
        USER_ID = (await me.json()).userId;
        authed = true;
      }
    } catch { /* server down ya session khatam — dobara login */ }
  }
  if (authed) {
    await startChat();
    return;
  }
  console.log('Login chahiye (ID + password admin ne diya hoga):');
  state = 'id';
  rl.setPrompt('ID: ');
  safePrompt();
})();
