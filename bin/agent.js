#!/usr/bin/env node
// dhanda CLI — PC par chalta hai, keys nahi rakhta, sirf server se baat karta hai.
// Zero-config: `npm install -g dhanda` ke baad bas `dhanda` likho.
// Pehli baar ID + password poochha jayega (jo admin ne diya ho), phir session save ho jayega.
// Login ek state machine se hota hai (question() nahi) taaki fast/piped input bhi na khoye.
// Usage: dhanda | dhanda -m <model> | dhanda --list-models | dhanda --logout
// Chat me shortcuts: /model, /models, /provider, /server, /autoswitch, /whoami, /read, /quotes, /help, /clear, /delete, /logout, /exit

import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_SERVERS } from '../lib/defaults.js';
import { namedServers, pickServer, fetchWithFallback } from '../lib/server-client.js';
import { randomQuote, formatQuote, listCategories, quotesIn } from '../lib/quotes.js';
import {
  loadProjectMemory, saveProjectMemory, addFact, recordFile, recordError,
  recordScreenshot, recordTurn, extractFromUserMessage, buildMemoryBlock, formatMemory,
} from '../lib/memory.js';
import { readClipboardImage, isNewClipboardImage, buildImageMessageContent, stripImagesFromMessages, enqueueScreenshot, isClipboardSupported, captureFullScreenImage, isScreenshotSupported, MAX_PENDING_SCREENSHOTS, loadImageFile, discardCapture, recycleCaptures } from '../lib/clipboard.js';
import { loadChatHistory, saveChatHistory, clearChatHistory, sanitizeHistory, repairToolTranscript } from '../lib/chat-history.js';
import { runLocalTool } from '../lib/local-tools.js';
import { addVisualPart, visualSummary } from '../lib/visual-memory.js';

const execAsync = promisify(exec);

// Env var mile to wahi jeetta hai, warna package ke baked default servers chalte hain.
// Pehla server primary hai (Azure); /server se badal sakte ho, aur current
// server jawab na de to doosra apne aap try hota hai.
const SERVERS = namedServers(process.env, DEFAULT_SERVERS);
if (!SERVERS.length) SERVERS.push({ name: 'local', label: 'Local', url: 'http://localhost:3000' });
let SERVER = SERVERS[0].url;
const SESSION_FILE = path.join(os.homedir(), '.dhanda', 'session.json');

function serverName(url) {
  return SERVERS.find(s => s.url === url)?.label || url;
}

// Server choice session file me yaad rakho taaki agli baar wahi se shuru ho.
// Purani session file me server field na ho to bhi crash nahi — token bacha
// rehta hai, bas default server se shuruaat hoti hai.
function rememberServer() {
  const s = loadSession();
  if (s && s.token) saveSession({ ...s, server: SERVER });
}

// Jo server jawab de, use current bana lo — agli requests wahi se shuru
// hongi. Har server ko ek request me zyada se zyada ek baar try karte
// hain, isliye ping-pong nahi hota. timeoutMs har attempt ki alag ghadi
// hai (Render cold start ~50s le sakta hai).
async function serverFetch(path, options = {}, timeoutMs = 65_000) {
  const ordered = [SERVER, ...SERVERS.map(s => s.url).filter(u => u !== SERVER)];
  const { res, server } = await fetchWithFallback(ordered, path, { ...options, timeoutMs });
  if (server !== SERVER) {
    console.log(`(${serverName(SERVER)} server jawab nahi de raha — ${serverName(server)} server par switch ho gaya)`);
    SERVER = server;
    rememberServer();
  }
  return res;
}

const args = process.argv.slice(2);
const REVIEW_WRITES = args.includes('--review-writes');
function argVal(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

const QUICK_COMMANDS = [
  ['/model', 'Model chuno'],
  ['/provider', 'Provider chuno'],
  ['/server', 'Server badlo (Azure/Render)'],
  ['/image', 'Image file attach karo'],
  ['/ss', 'Screenshot attach karo'],
  ['/retry', 'Last failed message dobara bhejo'],
  ['/clear', 'Nayi chat shuru karo'],
  ['/help', 'Saare shortcuts dekho'],
  ['/exit', 'Dhanda band karo'],
];
const SLASH_COMMANDS = [...QUICK_COMMANDS.map(([command]) => command),
  '/models', '/provider', '/server', '/autoswitch', '/read', '/remember', '/memory', '/skipshot',
  '/quotes', '/whoami', '/logout', '/delete', '/quit', '/quote'].sort();

const HELP_TEXT = `dhanda — personal terminal coding agent
Usage:
  dhanda                 chat kholo (default model: auto = pehla available provider)
  dhanda -m <model>      specific model se chat
  dhanda --list-models   available models dekho
  dhanda --version       version dekho
  dhanda --logout        is PC se logout karo
  dhanda --review-writes file edit se pehle diff aur approval dikhao
Chat me shortcuts:
  /                      quick menu kholo (command complete karne ke liye Tab dabao)
  /model [name|number]   Auto ya provider model chuno (number ya arrow keys)
  /autoswitch            wapas auto rotation par jao (current provider filter ke saath)
  /models                available models dekho
  /whoami                user, provider filter aur model choice dikhao
  /provider <name>       sirf us provider ke models me rotate karo (model auto ho jata hai)
  /provider list         configure hue providers + current filter dekho
  /provider auto         filter hatao, sab providers par wapas auto rotation
  /server [name|number]  server dekho/badlo (azure ya render) — ek server jawab na de to CLI khud doosre par chala jata hai, chat aur login dono bache rehte hain
  /read <file>           file padho aur usko agle jawab ke liye AI ko do
  /memory                is project ke baare me kya yaad hai, dikhao
  /remember <fact>       ek fact hamesha ke liye yaad rakho (jaise: /remember project ka database port 5432 hai)
  /ss [message]          pura screen ka screenshot lo aur attach karo (message likho to screenshot ke saath turant bhej do, bina message ke agle message me attach hoga)
  /image "path" [text]    PNG, JPG ya WebP attach karo
  /retry                 last failed message aur attachments dobara bhejo
  /skipshot              pending screenshots ko ignore karo (agle message me attach nahi hongi)
  /quotes [category]     ek quote dikhao (categories: /quotes list)
  /clear                 nayi chat shuru karo — saved chat history saaf ho jayegi (project memory SAHI rehti hai — /memory se dekho)
  /delete                dhanda ko is PC se hatane ka 2-step tareeka dikhao
  /logout                logout karke band karo
  /help                  ye list dikhao
  /exit                  band karo
Memory: har project ki memory sirf is PC par ~/.dhanda/memory/ me save hoti hai —
  dobara kholo to bhi yaad rahega tum kis kaam par the. Project badlo to memory badal jati hai.
Chat: puri chat har message ke baad ~/.dhanda/chats/ me save hoti hai — terminal
  band/delete karke dobara kholo, usi directory me pichli chat wapas aa jayegi.
  Nayi chat ke liye /clear likho.
Screenshot: /ss likho to Dhanda khud pura screen ka screenshot leke attach kar dega.
  Ya Windows par Win+Shift+S se screenshot copy karo — Dhanda usko khud detect
  karke agle message ke saath attach kar dega. Lagatar 4 screenshot bhi lo to chaaron
  ek saath attach hongi (zyada se zyada 8), order me. Screenshot wali request sirf
  vision model ko jati hai, text-only model ko kabhi nahi. Band karna ho to DHANDA_NO_CLIPBOARD=1 set karo.
Rule:
  Auto mode me ek model fail ho to wahi query + context agle model ko jata hai,
  jab tak koi model jawab na de ya sab fail na ho jayein.
  /model se specific model chuno to uski failure par chupchaap dusra model
  NAHI aayega — specific choice kabhi silently switch nahi karti.
  Single session: ek ID ek waqt par sirf ek jagah chalegi — nayi login
  purani jagah ka session khatam kar degi (wahan 401 aayega, dobara login karna hoga).`;

if (args.includes('--version') || args.includes('-v')) {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(`dhanda v${pkg.version}`);
  } catch { console.log('dhanda (version pata nahi chala)'); }
  process.exit(0);
}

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

// Server-side logout best-effort: server na mile to bhi local session saaf karo.
async function serverLogout() {
  const s = loadSession();
  if (!s || !s.token) return;
  try {
    await serverFetch('/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}` },
    }, 5_000);
  } catch { /* server unreachable — local logout phir bhi hoga */ }
}

if (args.includes('--logout')) {
  await serverLogout();
  clearSession();
  console.log('Logout ho gaya.');
  process.exit(0);
}

// ---- State (handler se pehle init, taaki koi line TDZ me na fase) ----
let TOKEN = null;
let USER_ID = null;
let MODEL = argVal('-m') || argVal('--model') || 'auto';
let modelProvider = null;
// Provider filter: null = sab providers; naam = sirf us provider me rotation.
// Specific model chune par ye filter ignore hota hai (callServer dekho).
let PROVIDER = null;
// Project memory — sirf is PC par, cwd ke hisaab se. Restart ke baad bhi yaad rahe.
let projectMemory = loadProjectMemory(process.cwd());
// Clipboard screenshots — Win+Shift+S se copy ki hui images, agle message tak pending.
// Lagatar kai screenshot lo to sab queue me judti jati hain (zyada se zyada 8),
// aur ek hi message me order ke saath attach hoti hain.
let pendingScreenshots = [];
let lastClipboardHash = null;
let clipboardPollTimer = null;
let clipboardPollInFlight = false;
let clipboardFullWarned = false;
const CLIPBOARD_POLL_MS = 1_000;
// Permanent coding instructions bin/SKILL.md me rehti hain — har startup
// par wahi system prompt banti hai, har model/provider ke liye ek jaise.
// File na mile (purana install) to chhota fallback chale, crash kabhi nahi.
function loadSkill() {
  try {
    const text = fs.readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8').trim();
    if (text) return text;
  } catch { /* fallback neeche hai */ }
  return 'You are Dhanda, a React coding assistant in the VS Code terminal. ' +
    'Implement exactly what the user asks, nothing extra. Write simple, short ' +
    'React code with no comments and no unnecessary CSS.';
}
const BASE_SYSTEM_CONTENT = loadSkill() + '\n\nWorking directory: ' + process.cwd();
function buildSystemMessage() {
  return { role: 'system', content: BASE_SYSTEM_CONTENT + buildMemoryBlock(projectMemory) };
}
let messages = [];
let retryTurn = null;
let cachedModels = null;
let state = 'boot'; // boot | id | password | chat
let pendingId = '';
let pendingInput = null;
let exiting = false;

function completeCommand(line) {
  if (state !== 'chat' || pendingInput || !/^\/[a-z]*$/i.test(line)) return [[], line];
  return [SLASH_COMMANDS.filter(command => command.startsWith(line)), line];
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: 'dhanda> ',
  completer: completeCommand,
});

// Drain ke dauraan /exit se rl band ho sakta hai — band rl par prompt() crash karta hai.
function safePrompt() {
  if (!rl.closed) rl.prompt();
}

// Memory save karo — kabhi throw nahi karta (lib/memory.js dekho).
function saveMemory() {
  saveProjectMemory(projectMemory);
}

// Puri chat disk par save karo — terminal band/delete ho jaye to bhi
// dobara kholne par chat wapas mile. Har message ke baad bulaya jata hai,
// taaki beech me band hone par bhi aakhiri message na khoye.
function persistChat(history = messages) {
  saveChatHistory(process.cwd(), history);
}

// Clipboard ek baar check karo: nayi screenshot ho to queue me jodo aur
// batao. Lagatar screenshot lene par har nayi image queue me judti hai —
// clipboard me sirf sabse nayi image rehti hai, isliye background polling
// zaroori hai, warna pehli screenshots kho jayengi.
// Non-Windows par ye turant null deta hai, chat normal chalti hai.
async function checkClipboardOnce(showPromptAfter = false) {
  if (clipboardPollInFlight) return false;
  clipboardPollInFlight = true;
  try {
    const shot = await readClipboardImage();
    if (rl.closed || state !== 'chat' || !shot || !isNewClipboardImage(shot.hash, lastClipboardHash)) {
      discardCapture(shot);
      return false;
    }
    // Hash hamesha update karo — /skipshot ke baad wahi image dobara na jude,
    // aur queue full hone par bhi wahi image baar-baar try na ho.
    lastClipboardHash = shot.hash;
    const result = enqueueScreenshot(pendingScreenshots, shot, MAX_PENDING_SCREENSHOTS);
    pendingScreenshots = result.queue;
    if (!result.added) discardCapture(shot);
    if (result.added) {
      clipboardFullWarned = false;
      const n = pendingScreenshots.length;
      console.log(`\nScreenshot ${n} attached — agle message ke saath ${n === 1 ? 'ye screenshot' : `sab ${n} screenshots`} jayengi. Aur screenshot lo to wo bhi attach ho jayega. Ignore karne ke liye /skipshot likho.`);
      if (showPromptAfter && !rl.closed) { try { rl.prompt(true); } catch { safePrompt(); } }
      return true;
    }
    if (result.full && !clipboardFullWarned) {
      clipboardFullWarned = true;
      console.log(`\n${MAX_PENDING_SCREENSHOTS} screenshots already pending hain — pehle ye message bhejo, phir aur screenshot lo.`);
      if (showPromptAfter && !rl.closed) { try { rl.prompt(true); } catch { safePrompt(); } }
    }
    return false;
  } finally {
    clipboardPollInFlight = false;
  }
}

// Background polling: chat khula ho tab har 1 second me clipboard dekho,
// taaki lagatar liye gaye screenshot (jaise 4 ek ke baad ek) sab queue me
// aa jayein aur bhejne ke waqt PowerShell ka intezaar na karna pade —
// response fast rehta hai. Ek waqt par sirf ek check chalta hai.
function startClipboardPolling() {
  if (clipboardPollTimer || !isClipboardSupported()) return;
  void checkClipboardOnce(true);
  clipboardPollTimer = setInterval(() => {
    if (state !== 'chat' || rl.closed) return;
    checkClipboardOnce(true);
  }, CLIPBOARD_POLL_MS);
  if (typeof clipboardPollTimer.unref === 'function') clipboardPollTimer.unref();
}
function stopClipboardPolling() {
  if (clipboardPollTimer) { clearInterval(clipboardPollTimer); clipboardPollTimer = null; }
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
  { type: 'function', function: { name: 'project_tree', description: 'Project ka compact file tree dekho', parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: [] } } },
  { type: 'function', function: { name: 'read_file', description: 'File ka content padho', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'File me content likho (nayi ya overwrite)', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'list_files', description: 'Directory ki files dikhao', parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: [] } } },
  { type: 'function', function: { name: 'run_command', description: 'Terminal command chalao', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'remember_visual', description: 'Screenshot ki poori requirements checklist save karo taaki image hatne ke baad bhi har task yaad rahe. Ek entry per task: number, target file/component, behavior, exact constraints. Lambi list ko numbered parts me alag-alag calls me bhejo — har part judta hai, overwrite nahi hota. Har part 3500 characters se chhota rakho.', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } } },
];

function canPrompt() {
  return process.stdin.isTTY && process.stdout.isTTY && !rl.closed;
}

function askTerminal(prompt, move) {
  return new Promise((resolve) => {
    const previousPrompt = rl.getPrompt();
    pendingInput = {
      move,
      finish(line) {
        pendingInput = null;
        rl.setPrompt(previousPrompt);
        resolve(line);
      },
    };
    rl.setPrompt(prompt);
    safePrompt();
  });
}

async function approveTool(description) {
  if (!canPrompt()) return false;
  console.log('\n' + description);
  const answer = await askTerminal('Allow? [y/N] ');
  return ['y', 'yes', 'approve'].includes(answer?.trim().toLowerCase());
}

// Session kick: doosri jagah login hui to ye PC ka session mar gaya.
// Local session saaf karo, chat khatam karo, ID prompt par wapas jao.
// Kabhi auto-retry mat karo, warna kick loop ban jayega.
function sessionKicked() {
  clearSession();
  TOKEN = null;
  messages = [];
  retryTurn = null;
  cachedModels = null;
  pendingScreenshots.forEach(discardCapture);
  pendingScreenshots = [];
  clipboardFullWarned = false;
  MODEL = 'auto';
  modelProvider = null;
  PROVIDER = null;
  console.log('Session khatam ho gaya — isi ID se doosri jagah login hua hai, isliye is PC ka session band kar diya gaya. Dobara login karo.');
  state = 'id';
  rl.setPrompt('ID: ');
  safePrompt();
}

async function callServer(msgs, route) {
  // Provider filter sirf auto mode me bhejo — specific model ki choice par
  // filter ignore hota hai, warna specific silently switch ho jayega.
  const body = { messages: [buildSystemMessage(), ...repairToolTranscript(msgs)], tools, model: MODEL };
  if (MODEL === 'auto' && PROVIDER) body.provider = PROVIDER;
  if (MODEL !== 'auto' && modelProvider) body.modelProvider = modelProvider;
  if (route) {
    body.model = route.model;
    body.modelProvider = route.provider;
    delete body.provider;
  }
  const bodyText = JSON.stringify(body);
  // Server 5,000,000 bytes par 413 deta hai — bhejne se pehle hi roko,
  // taaki badi screenshots + lambi history bekaar me na jaye.
  if (Buffer.byteLength(bodyText) > 4_900_000) {
    throw new Error('Message bahut bada hai (5 MB server limit) — kam screenshots bhejo, ya /clear karke dobara try karo.');
  }
  const res = await serverFetch('/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: bodyText,
  }, 120_000);
  const data = await res.json();
  if (!res.ok) {
    const e = new Error(data.error || `Server HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  const toolCalls = data?.tool_calls ?? [];
  if (!Array.isArray(toolCalls) || toolCalls.some(call => !call?.id || typeof call.function?.name !== 'string')
      || (typeof data?.content !== 'string' && !toolCalls.length)) {
    throw new Error('Server ka chat response invalid hai.');
  }
  const provider = res.headers?.get('X-Dhanda-Provider');
  const model = res.headers?.get('X-Dhanda-Model');
  return { message: data, route: provider && model ? { provider, model } : null };
}

async function fetchModels() {
  const res = await serverFetch('/models', {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const data = await res.json();
  if (!res.ok) {
    const e = new Error(data.error || `HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  const flat = [];
  for (const p of data.models) {
    for (const m of p.models) flat.push({ provider: p.provider, model: m });
  }
  return flat;
}

async function availableModels(refresh = false) {
  if (!refresh && cachedModels?.expires > Date.now()) return cachedModels.list;
  try {
    const list = await fetchModels();
    cachedModels = { list, expires: Date.now() + 30_000 };
    return list;
  } catch (e) {
    if (e.status === 401 && state === 'chat') sessionKicked();
    else console.log('Models nahi la paya:', e.message);
    return null;
  }
}

async function showModels() {
  const list = await availableModels(true);
  if (!list) return [];
  if (!list.length) console.log('Koi model configure nahi hai.');
  list.forEach((m, i) => console.log(`  ${i + 1}. ${m.provider}/${m.model}`));
  return list;
}

function useAutoModel() {
  MODEL = 'auto';
  modelProvider = null;
  console.log(PROVIDER ? 'Model Auto · ' + PROVIDER : 'Model Auto · sab configured providers');
}

async function chooseWithArrows(labels, current = 0, displayOffset = 0) {
  const prompt = () => `Choose [${current + displayOffset}. ${labels[current]}] > `;
  console.log('↑/↓ ya number · Enter select · Esc cancel');
  const answer = await askTerminal(prompt(), step => {
    current = (current + step + labels.length) % labels.length;
    rl.setPrompt(prompt());
    safePrompt();
  });
  if (answer === null) return null;
  const value = answer.trim();
  const index = value === '' ? current : /^\d+$/.test(value) ? Number(value) - displayOffset : -1;
  if (index < 0 || index >= labels.length) {
    console.log('List se valid number chuno.');
    return null;
  }
  return index;
}

async function selectModel(arg) {
  if (arg === 'auto' || arg === '0') {
    useAutoModel();
    return;
  }

  const list = await availableModels();
  if (!list) return;
  const autoLabel = PROVIDER ? 'Auto · ' + PROVIDER : 'Auto';
  const labels = [autoLabel, ...list.map(m => `${m.provider}/${m.model}`)];
  const current = MODEL === 'auto' ? 0 : list.findIndex(m => m.model === MODEL && (!modelProvider || m.provider === modelProvider)) + 1;
  let choice = arg;
  if (!choice) {
    console.log('Current model · ' + (MODEL === 'auto' ? autoLabel : (modelProvider ? modelProvider + '/' : '') + MODEL));
    labels.forEach((label, index) => console.log(`  ${index}. ${label}`));
    if (!canPrompt()) {
      console.log('Choose with /model <number> or /model <provider>/<model>.');
      return;
    }
    const index = await chooseWithArrows(labels, current);
    if (index === null) return;
    choice = String(index);
  }
  if (choice === '0' || choice === 'auto') {
    useAutoModel();
    return;
  }
  const picked = /^\d+$/.test(choice)
    ? list[Number(choice) - 1]
    : list.find(m => `${m.provider}/${m.model}` === choice) || list.find(m => m.model === choice);
  if (!picked) {
    console.log(`Model "${choice}" nahi mila. /model se list kholo.`);
    return;
  }
  MODEL = picked.model;
  modelProvider = picked.provider;
  console.log(`Model badal gaya: ${picked.provider}/${picked.model}`);
}

async function selectProvider(arg) {
  if (arg === 'auto' || arg === 'all') {
    PROVIDER = null;
    useAutoModel();
    return;
  }
  const list = await availableModels();
  if (!list) return;
  const allowed = [...new Set(list.map(item => item.provider))];
  let provider = arg;
  if (!arg || arg === 'list') {
    const labels = ['All providers', ...allowed];
    console.log('Current provider · ' + (PROVIDER || labels[0]));
    labels.forEach((label, index) => console.log(`  ${index}. ${label}`));
    if (arg || !canPrompt()) return;
    const index = await chooseWithArrows(labels, Math.max(0, allowed.indexOf(PROVIDER) + 1));
    if (index === null) return;
    provider = index ? allowed[index - 1] : null;
  } else if (!allowed.includes(arg)) {
    console.log('Provider nahi mila. /provider se available providers dekho.');
    return;
  }
  PROVIDER = provider;
  useAutoModel();
}

// /server — current server dikhao aur badlo. Chat aur login dono bache
// rehte hain kyunki dono server ek hi database padhte hain. Switch ke
// baad /me se check karte hain; 401 aaye to chat saaf kiye bina dobara
// login maangte hain, crash nahi hota.
async function selectServer(arg) {
  let picked = pickServer(arg, SERVERS);
  if (arg && !picked) {
    console.log(`Server "${arg}" nahi mila. /server se list dekho.`);
    return;
  }
  if (!picked) {
    console.log('Current server · ' + serverName(SERVER));
    SERVERS.forEach((s, i) => console.log(`  ${i + 1}. ${s.label} (${s.name})${s.url === SERVER ? ' — current' : ''}`));
    if (!canPrompt()) {
      console.log('Choose with /server <name> or /server <number>.');
      return;
    }
    const index = await chooseWithArrows(SERVERS.map(s => s.label), Math.max(0, SERVERS.findIndex(s => s.url === SERVER)), 1);
    if (index === null) return;
    picked = SERVERS[index];
  }
  if (picked.url === SERVER) {
    console.log(`Pehle se ${picked.label} server par ho.`);
    return;
  }
  SERVER = picked.url;
  rememberServer();
  cachedModels = null;
  console.log(`Server badal gaya: ${picked.label}. Check kar raha hoon…`);
  try {
    const me = await serverFetch('/me', { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (me.ok && SERVER === picked.url) {
      console.log(`${picked.label} server chal raha hai, login bhi wahi hai. Chat wahi se aage badhegi.`);
    } else if (me.ok) {
      console.log(`${picked.label} jawab nahi de raha tha, isliye ${serverName(SERVER)} par hi reh gaye. Chat aur login dono salamat hain.`);
    } else if (me.status === 401) {
      console.log('Is server par session nahi chala — dobara login karo, chat saved hai.');
      clearSession();
      TOKEN = null;
      state = 'id';
      rl.setPrompt('ID: ');
    } else {
      console.log(`${picked.label} server ne HTTP ${me.status} diya — agla message khud doosre server par try hoga agar ye jawab na de.`);
    }
  } catch (e) {
    console.log(`${picked.label} server abhi jawab nahi de raha (${e.message}) — agla message khud doosre server par chala jayega.`);
  }
}

async function attachImage(arg) {
  let file;
  let prompt = '';
  if (!arg && canPrompt()) {
    const input = await askTerminal('Image path > ');
    if (!input?.trim()) return;
    file = input.trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
  } else {
    const parts = arg.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]+))?$/);
    if (!parts) { console.log('Use /image "path" [message].'); return; }
    file = parts[1] || parts[2] || parts[3];
    prompt = parts[4] || '';
  }
  try {
    const result = enqueueScreenshot(pendingScreenshots, loadImageFile(file));
    pendingScreenshots = result.queue;
    if (!result.added) {
      console.log(result.full ? 'Attachment queue full hai.' : 'Image already attached hai.');
    } else if (prompt) {
      await processChatLine(prompt, false);
    } else {
      console.log('Image attached. Message likho ya image-only request ke liye Enter dabao.');
    }
  } catch (error) {
    console.log('Image attach nahi hui · ' + error.message);
  }
}

async function processChatLine(line, showPrompt = true) {
  const text = line.trim() || (pendingScreenshots.length ? 'Use the attached image as a React UI reference.' : '');

  if (text.startsWith('/')) {
    const [cmd, ...rest] = text.split(' ');
    const arg = rest.join(' ').trim();
    if (cmd === '/exit' || cmd === '/quit') { exiting = true; rl.close(); return; }
    if (cmd === '/logout') { exiting = true; await serverLogout(); clearSession(); console.log('Logout ho gaya.'); rl.close(); return; }
    if (cmd === '/whoami') {
      console.log(`User: ${USER_ID}`);
      console.log(`Server: ${serverName(SERVER)} (/server se badlo)`);
      console.log(`Provider filter: ${PROVIDER || 'koi nahi (sab providers)'}`);
      console.log(`Model: ${modelProvider ? modelProvider + '/' : ''}${MODEL}`);
    }
    else if (cmd === '/autoswitch') {
      MODEL = 'auto';
      modelProvider = null;
      console.log('Auto rotation par wapas aa gaye — rotation ' + (PROVIDER ? `sirf ${PROVIDER} ke models me` : 'sab providers par') + ' chalegi.');
    }
    else if (cmd === '/') {
      console.log('Dhanda shortcuts');
      const labels = QUICK_COMMANDS.map(([command, label]) => `${label} · ${command}`);
      labels.forEach((label, index) => console.log(`  ${index}. ${label}`));
      if (canPrompt()) {
        const index = await chooseWithArrows(labels);
        if (index !== null) await processChatLine(QUICK_COMMANDS[index][0], false);
      } else console.log('Shortcut likho ya Tab se complete karo.');
    }
    else if (cmd === '/help') { console.log(HELP_TEXT); }
    else if (cmd === '/clear') { messages = []; retryTurn = null; clearChatHistory(process.cwd()); console.log('Nayi chat shuru — saved chat history saaf ho gayi, project memory saved hai (/memory se dekho).'); }
    else if (cmd === '/retry') {
      if (retryTurn) {
        console.log('Last message dobara bhej raha hoon…');
        await sendTurn(retryTurn);
      } else console.log('Retry ke liye koi failed message nahi hai.');
    }
    else if (cmd === '/memory') { console.log(formatMemory(projectMemory)); }
    else if (cmd === '/remember') {
      if (!arg) { console.log('Usage: /remember <fact>  (jaise: /remember project ka database port 5432 hai)'); }
      else {
        projectMemory = addFact(projectMemory, arg);
        saveMemory();
        console.log('Yaad rakh liya: ' + arg);
      }
    }
    else if (cmd === '/image') { await attachImage(arg); }
    else if (cmd === '/ss') {
      if (!isScreenshotSupported()) {
        console.log('/ss sirf Windows par chalta hai — wahan Dhanda khud pura screen capture karta hai. Is OS par screenshot copy karke bhejo, ya file ka path batao.');
      } else {
        console.log('Pura screen ka screenshot le raha hoon...');
        const shot = await captureFullScreenImage();
        if (!shot || !shot.hash) {
          console.log('Screenshot nahi le paya' + (shot && shot.error ? ` — wajah: ${shot.error}` : '') + ' — dobara try karo, ya Win+Shift+S se copy karke bhejo.');
        } else {
          // Clipboard poll wahi image dobara na jode — hash pehle se yaad rakho.
          lastClipboardHash = shot.hash;
          const result = enqueueScreenshot(pendingScreenshots, shot, MAX_PENDING_SCREENSHOTS);
          pendingScreenshots = result.queue;
          if (!result.added) {
            discardCapture(shot);
            console.log(result.full ? `${MAX_PENDING_SCREENSHOTS} screenshots already pending hain — pehle ye message bhejo, phir /ss karo.` : 'Ye screenshot pehle se attached hai.');
          } else if (arg) {
            // /ss ke saath message bhi likha hai — screenshot attach karke turant bhejo.
            await processChatLine(arg, false);
          } else {
            console.log(`Screenshot attached (${pendingScreenshots.length} pending) — ab apna message likho, screenshot usi ke saath jayega. Ignore karne ke liye /skipshot.`);
          }
        }
      }
    }
    else if (cmd === '/skipshot') {
      const skipped = new Set([...pendingScreenshots, ...(retryTurn?.attached ?? [])]).size;
      pendingScreenshots.forEach(discardCapture);
      if (retryTurn?.attached.length) {
        retryTurn.attached = [];
        retryTurn.request[0].content = retryTurn.text;
      }
      pendingScreenshots = [];
      clipboardFullWarned = false;
      // lastClipboardHash waisa hi rehta hai, isliye wahi image dobara nahi judegi.
      console.log(skipped ? `${skipped} pending screenshot(s) ignore kar di — agle message me attach nahi hongi.` : 'Koi pending screenshot nahi hai — kuch ignore nahi hua.');
    }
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
          messages = sanitizeHistory([...messages, { role: 'user', content: `File ${arg} ka content:\n${shown}` }]);
          projectMemory = recordFile(projectMemory, 'read', arg);
          saveMemory();
          persistChat();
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
    else if (cmd === '/provider') { await selectProvider(arg); }
    else if (cmd === '/server') { await selectServer(arg); }
    else if (cmd === '/model') { await selectModel(arg); }
    else if (cmd === '/delete') {
      const sessionDir = path.dirname(SESSION_FILE);
      if (arg !== 'confirm') {
        console.log('DHANDA HATANE KA WARNING — abhi kuch delete NAHI hua hai.');
        console.log('Confirm karne par ye delete hoga:');
        console.log(`  1. Session directory: ${sessionDir} (session.json + project memory + saved chat history ke saath)`);
        console.log('  2. Globally installed dhanda npm package (npm uninstall -g dhanda)');
        console.log('Ye KABHI delete nahi hoga:');
        console.log('  - Is directory ki koi bhi file, aur AI ne tools se jo bhi file banayi ya badli hai');
        console.log('  - Tumhara koi bhi code ya project file');
        console.log('  - Server par tumhara user account (ye account deletion nahi hai — dobara install karke wahi ID se login ho jayega)');
        console.log('Aage badhne ke liye likho: /delete confirm');
      } else {
        exiting = true;
        console.log('Delete confirm ho gaya — ab session directory aur global package hata raha hoon...');
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
          console.log(`Session directory delete ho gayi: ${sessionDir}`);
        } catch (e) { console.log('Session directory delete nahi ho payi:', e.message); }
        try {
          const { stdout, stderr } = await execAsync('npm uninstall -g dhanda', { timeout: 60000 });
          const out = (stdout + stderr).trim();
          console.log('npm uninstall -g dhanda: ' + (out || 'ho gaya'));
        } catch (e) {
          console.log('npm uninstall apne aap nahi ho paya (Windows par chalti hui files lock ho sakti hain): ' + e.message);
          console.log('Manual fallback: is CLI se nikalne ke baad PowerShell me `npm uninstall -g dhanda` chalao,');
          console.log(`aur agar ${sessionDir} folder bacha ho to use haath se delete kar do.`);
        }
        console.log('dhanda is PC se hat gaya (upar jo bacha ho wo manual fallback se hata do).');
        rl.close();
        process.exit(0);
      }
    }
    else console.log('Unknown command. /help likho.');
    if (showPrompt && state === 'chat') safePrompt();
    return;
  }

  if (text.toLowerCase() === 'exit' || text.toLowerCase() === 'quit') { exiting = true; rl.close(); return; }
  if (!text) { if (showPrompt) safePrompt(); return; }
  if (retryTurn && (retryTurn.delivered || !retryTurn.attached.length)) {
    messages = sanitizeHistory([...messages, ...retryTurn.request]);
  }
  retryTurn = null;
  projectMemory = extractFromUserMessage(projectMemory, text);
  const attached = pendingScreenshots.slice();
  const content = attached.length ? buildImageMessageContent(text, attached) : text;
  await sendTurn({ text, attached, request: [{ role: 'user', content }], delivered: false, rounds: 0 });
  if (showPrompt && state === 'chat') safePrompt();
}

async function sendTurn(turn) {
  const { text, attached, request } = turn;
  if (attached.length && !turn.delivered) console.log(attached.length + ' screenshot(s) is message ke saath attach kar raha hoon.');
  // Persist a text-only draft so interrupted turns keep the user's prompt.
  persistChat([...messages, ...request]);
  let aiReply = '';
  try {
    // 10 round me bada multi-file kaam aadha ruk jata tha. Ab seema 30 hai,
    // par wahi tool call baar-baar dohrane par loop pehchan kar ruk jate hain.
    const MAX_ROUNDS = 30;
    if (!turn.toolSignatures) turn.toolSignatures = new Map();
    for (; turn.rounds < MAX_ROUNDS; turn.rounds++) {
      const selection = JSON.stringify([MODEL, modelProvider, PROVIDER]);
      const { message: msg, route } = await callServer([...messages, ...request], turn.selection === selection ? turn.route : null);
      turn.selection = selection;
      turn.route = route;
      if (!turn.delivered && attached.length) {
        pendingScreenshots = pendingScreenshots.filter(shot => !attached.includes(shot));
        clipboardFullWarned = false;
        request[0] = stripImagesFromMessages([request[0]])[0];
        for (const shot of attached) delete shot.dataUrl;
        void recycleCaptures(attached).catch(() => {
          console.log('Screenshot Recycle Bin mein nahi gaya. Temporary file · ' + attached.filter(shot => shot.capturePath).map(shot => shot.capturePath).join(', '));
        });
      }
      turn.delivered = true;
      if (!Array.isArray(msg.tool_calls) || !msg.tool_calls.length) {
        request.push(msg);
        aiReply = String(msg.content || '');
        console.log('\n' + aiReply + '\n');
        break;
      }
      const results = [];
      let looping = false;
      for (const tc of msg.tool_calls) {
        const signature = tc.function.name + ':' + String(tc.function.arguments || '').slice(0, 400);
        const seen = (turn.toolSignatures.get(signature) || 0) + 1;
        turn.toolSignatures.set(signature, seen);
        if (seen >= 4 && tc.function.name !== 'remember_visual') looping = true;
        const name = tc.function.name;
        let args;
        let out;
        try { args = JSON.parse(tc.function.arguments || '{}'); }
        catch { out = 'Error: Tool arguments valid JSON nahi hain.'; }
        if (args && typeof args === 'object' && !Array.isArray(args)) {
          if (name === 'read_file') console.log(`→ reading ${JSON.stringify(args.path)}`);
          if (name === 'list_files') console.log(`→ listing ${JSON.stringify(args.dir || '.')}`);
          if (name === 'remember_visual') {
            out = addVisualPart(turn, args.summary).message;
          } else {
            out = await runLocalTool(name, args, {
              cwd: process.cwd(),
              approve: approveTool,
              confirmWrites: REVIEW_WRITES,
            });
            if (name === 'write_file' && !out.startsWith('Error:')) console.log(out);
          }
        }
        out ??= 'Error: Tool arguments object hone chahiye.';
        if (out.startsWith('Error:')) {
          projectMemory = recordError(projectMemory, out);
        } else {
          if (name === 'read_file') projectMemory = recordFile(projectMemory, 'read', args.path);
          if (name === 'write_file') projectMemory = recordFile(projectMemory, 'written', args.path);
        }
        results.push({ role: 'tool', tool_call_id: tc.id, content: out });
      }
      request.push({ ...msg, content: msg.content ?? '' }, ...results);
      if (looping) {
        aiReply = 'Wahi tool call baar-baar dohra raha tha, isliye ruk gaya. Jo kaam ho gaya wo files me hai; bacha hua kaam dobara bolo to wahi se aage badhunga.';
        console.log('\n' + aiReply + '\n');
        break;
      }
      if (turn.rounds === MAX_ROUNDS - 1) {
        aiReply = MAX_ROUNDS + ' round ho gaye, kaam yahin roka hai. Jo ho gaya wo files me hai; bache hue task number bata kar dobara bolo to aage badhunga.';
        console.log('\n' + aiReply + '\n');
      }
    }
  } catch (e) {
    if (e.status === 401 && state === 'chat') {
      persistChat(turn.delivered ? [...messages, ...request] : messages);
      sessionKicked();
      return;
    }
    console.log('Error:', e.message);
    if (!turn.delivered && attached.length) console.log('Screenshots pending hain. /skipshot se hata sakte ho.');
    console.log('/retry se isi message ko dobara bhejo.');
    // Keep tool results in the turn so a retry continues after any work already done.
    retryTurn = turn;
    projectMemory = recordError(projectMemory, e.message);
    saveMemory();
    persistChat(turn.delivered || !attached.length ? [...messages, ...request] : messages);
    return;
  }
  retryTurn = null;
  messages = sanitizeHistory([...messages, ...request]);
  projectMemory = recordTurn(projectMemory, text, aiReply);
  if (attached.length) {
    const summary = visualSummary(turn) || text + ' [' + attached.length + ' attachments]';
    projectMemory = recordScreenshot(projectMemory, summary);
  }
  saveMemory();
  persistChat();
}

async function startChat() {
  if (args.includes('--list-models')) {
    await showModels();
    exiting = true;
    rl.close();
    return;
  }
  state = 'chat';
  projectMemory = loadProjectMemory(process.cwd());
  messages = loadChatHistory(process.cwd());
  console.log('dhanda shuru · ' + USER_ID + '. Message likho, ya / + Enter se menu kholo.');
  console.log('Working directory: ' + process.cwd());
  if (messages.length) console.log('Pichli chat restore ho gayi (' + messages.length + ' messages) — wahi se aage badho, nayi chat ke liye /clear likho.');
  if (projectMemory.task) console.log('Continuing: ' + projectMemory.task);
  else if (projectMemory.facts.length || projectMemory.filesRead.length || projectMemory.filesWritten.length) console.log('Project memory loaded (' + projectMemory.projectName + ') — /memory se dekho kya yaad hai.');
  rl.setPrompt('dhanda> ');
  if (!rl.closed) startClipboardPolling();
  safePrompt();
}

function loginFailed(msg) {
  console.log(msg);
  state = 'id';
  rl.setPrompt('ID: ');
  safePrompt();
}

async function doLogin(id, pw) {
  try {
    const res = await serverFetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, password: pw }),
    });
    const data = await res.json();
    if (!res.ok) {
      loginFailed('Login fail: ' + (data.error || 'HTTP ' + res.status));
      return;
    }
    TOKEN = data.token;
    USER_ID = data.userId;
    saveSession({ server: SERVER, token: TOKEN, userId: USER_ID });
    console.log('Login ho gaya, welcome ' + USER_ID + '!');
    await startChat();
  } catch (e) {
    loginFailed('Login me error: ' + e.message);
  }
}

async function handleLine(line) {
  if (exiting) return;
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
    await doLogin(pendingId, line);
    return;
  }
  if (state === 'chat') await processChatLine(line);
}

async function startup() {
  const session = loadSession();
  let authed = false;
  if (session && session.token) {
    // Purani session file me server na ho, ya wo server ab list me na ho,
    // to default server se shuru karo — token dono server par chalta hai.
    if (SERVERS.some(s => s.url === session.server)) SERVER = session.server;
    try {
      const me = await serverFetch('/me', {
        headers: { Authorization: 'Bearer ' + session.token },
      });
      if (me.ok) {
        TOKEN = session.token;
        USER_ID = (await me.json()).userId;
        authed = true;
        if (session.server !== SERVER) saveSession({ server: SERVER, token: TOKEN, userId: USER_ID });
      } else if (me.status === 401) {
        clearSession();
        console.log('Session khatam ho gaya — isi ID se doosri jagah login hua hai, isliye is PC ka session band kar diya gaya. Dobara login karo.');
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
}

// Menu and approval input resolve the active turn directly.
let inputQueue = startup();
rl.on('line', (line) => {
  if (pendingInput) {
    pendingInput.finish(line);
    return;
  }
  inputQueue = inputQueue.then(() => handleLine(line)).catch((error) => {
    console.log('Error:', error.message);
    safePrompt();
  });
});
rl.on('history', history => {
  if (state !== 'chat' || pendingInput) history.shift();
});
function onPromptKey(_character, key) {
  if (!pendingInput) {
    // Some terminals insert a literal Tab instead of invoking the completer.
    if (key?.name !== 'tab' || !rl.line.endsWith('\t')) return;
    const typed = rl.line.slice(0, -1);
    const [matches] = completeCommand(typed);
    if (!matches.length) return;
    let prefix = matches[0];
    while (!matches.every(command => command.startsWith(prefix))) prefix = prefix.slice(0, -1);
    if (prefix === typed) console.log('\n' + matches.join('  '));
    rl.line = prefix;
    rl.cursor = prefix.length;
    rl.prompt(true);
    return;
  }
  const cancel = key?.name === 'escape';
  const move = pendingInput.move && (key?.name === 'up' || key?.name === 'down');
  if (!cancel && !move) return;
  rl.write(null, { ctrl: true, name: 'u' });
  rl.write(null, { ctrl: true, name: 'k' });
  if (cancel) pendingInput.finish(null);
  else pendingInput.move(key.name === 'up' ? -1 : 1);
}
process.stdin.on('keypress', onPromptKey);
rl.on('close', () => {
  stopClipboardPolling();
  process.stdin.off('keypress', onPromptKey);
  pendingInput?.finish(null);
});
process.once('exit', () => pendingScreenshots.forEach(discardCapture));
