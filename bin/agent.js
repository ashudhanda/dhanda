#!/usr/bin/env node
// dhanda CLI — PC par chalta hai, keys nahi rakhta, sirf server se baat karta hai.
// Zero-config: `npm install -g dhanda` ke baad bas `dhanda` likho.
// Pehli baar ID + password poochha jayega (jo admin ne diya ho), phir session save ho jayega.
// Login ek state machine se hota hai (question() nahi) taaki fast/piped input bhi na khoye.
// Usage: dhanda | dhanda -m <model> | dhanda --list-models | dhanda --logout
// Chat me shortcuts: /model, /models, /provider, /autoswitch, /whoami, /read, /quotes, /help, /clear, /delete, /logout, /exit

import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_SERVER_URL } from '../lib/defaults.js';
import { randomQuote, formatQuote, listCategories, quotesIn } from '../lib/quotes.js';
import {
  loadProjectMemory, saveProjectMemory, addFact, recordFile, recordError,
  recordScreenshot, recordTurn, extractFromUserMessage, buildMemoryBlock, formatMemory,
} from '../lib/memory.js';
import { readClipboardImage, isNewClipboardImage, buildImageMessageContent, stripImagesFromMessages, enqueueScreenshot, isClipboardSupported, captureFullScreenImage, isScreenshotSupported, MAX_PENDING_SCREENSHOTS } from '../lib/clipboard.js';
import { loadChatHistory, saveChatHistory, clearChatHistory } from '../lib/chat-history.js';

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
  dhanda --version       version dekho
  dhanda --logout        is PC se logout karo
Chat me shortcuts:
  /model <name|number>   model badlo (bina arg ke list dikhegi, /model auto = wapas auto rotation)
  /autoswitch            wapas auto rotation par jao (current provider filter ke saath)
  /models                available models dekho
  /whoami                user, provider filter aur model choice dikhao
  /provider <name>       sirf us provider ke models me rotate karo (model auto ho jata hai)
  /provider list         configure hue providers + current filter dekho
  /provider auto         filter hatao, sab providers par wapas auto rotation
  /read <file>           file padho aur usko agle jawab ke liye AI ko do
  /memory                is project ke baare me kya yaad hai, dikhao
  /remember <fact>       ek fact hamesha ke liye yaad rakho (jaise: /remember mushroom chamber me DHT22 D2 par hai)
  /ss [message]          pura screen ka screenshot lo aur attach karo (message likho to screenshot ke saath turant bhej do, bina message ke agle message me attach hoga)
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
    await fetch((s.server || SERVER) + '/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}` },
      signal: AbortSignal.timeout(5000),
    });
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
const BASE_SYSTEM_CONTENT = `Tu ek terminal coding agent hai. Task ke liye tools use kar: file padh, likh, list kar, command chala. Kaam hone par seedha jawab de. Working directory: ${process.cwd()}. IMPORTANT: agar user kisi file ka naam le (jaise excep.java, Counter.java), to bina clarification pooche TURANT read_file tool call kar ke wo file padh, phir usi par kaam kar. Sirf tab poochh kaunsi file chahiye jab user ne koi file ka naam hi nahi liya ho. Tool chalate waqt koi debug line mat chhap.`;
function buildSystemMessage() {
  return { role: 'system', content: BASE_SYSTEM_CONTENT + buildMemoryBlock(projectMemory) };
}
let SYSTEM_MSG = buildSystemMessage();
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

// Memory save karo — kabhi throw nahi karta (lib/memory.js dekho).
function saveMemory() {
  saveProjectMemory(projectMemory);
}

// Puri chat disk par save karo — terminal band/delete ho jaye to bhi
// dobara kholne par chat wapas mile. Har message ke baad bulaya jata hai,
// taaki beech me band hone par bhi aakhiri message na khoye.
function persistChat() {
  saveChatHistory(process.cwd(), messages);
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
    if (!shot || !isNewClipboardImage(shot.hash, lastClipboardHash)) return false;
    // Hash hamesha update karo — /skipshot ke baad wahi image dobara na jude,
    // aur queue full hone par bhi wahi image baar-baar try na ho.
    lastClipboardHash = shot.hash;
    const result = enqueueScreenshot(pendingScreenshots, shot, MAX_PENDING_SCREENSHOTS);
    pendingScreenshots = result.queue;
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

// Session kick: doosri jagah login hui to ye PC ka session mar gaya.
// Local session saaf karo, chat khatam karo, ID prompt par wapas jao.
// Kabhi auto-retry mat karo, warna kick loop ban jayega.
function sessionKicked() {
  clearSession();
  TOKEN = null;
  messages = [buildSystemMessage()];
  MODEL = 'auto';
  PROVIDER = null;
  console.log('Session khatam ho gaya — isi ID se doosri jagah login hua hai, isliye is PC ka session band kar diya gaya. Dobara login karo.');
  state = 'id';
  rl.setPrompt('ID: ');
  safePrompt();
}

async function callServer(msgs) {
  // Provider filter sirf auto mode me bhejo — specific model ki choice par
  // filter ignore hota hai, warna specific silently switch ho jayega.
  const body = { messages: msgs, tools, model: MODEL };
  if (MODEL === 'auto' && PROVIDER) body.provider = PROVIDER;
  const bodyText = JSON.stringify(body);
  // Server 5,000,000 bytes par 413 deta hai — bhejne se pehle hi roko,
  // taaki badi screenshots + lambi history bekaar me na jaye.
  if (bodyText.length > 4_900_000) {
    throw new Error('Message bahut bada hai (5 MB server limit) — kam screenshots bhejo, ya /clear karke dobara try karo.');
  }
  const res = await fetch(SERVER + '/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: bodyText,
  });
  const data = await res.json();
  if (!res.ok) {
    const e = new Error(data.error || `Server HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

async function fetchModels() {
  const res = await fetch(SERVER + '/models', { headers: { Authorization: `Bearer ${TOKEN}` } });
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

async function showModels() {
  try {
    const list = await fetchModels();
    if (!list.length) { console.log('Koi model configure nahi hai.'); return list; }
    list.forEach((m, i) => console.log(`  ${i + 1}. ${m.provider}/${m.model}`));
    return list;
  } catch (e) {
    if (e.status === 401 && state === 'chat') { sessionKicked(); return []; }
    console.log('Models nahi la paya:', e.message);
    return [];
  }
}

// Ek chat line process karo (slash commands + tool loop).
async function processChatLine(line, showPrompt = true) {
  const text = line.trim();

  if (text.startsWith('/')) {
    let skipClipboardCheck = false; // /ss ke baad purani clipboard image na jude
    const [cmd, ...rest] = text.split(' ');
    const arg = rest.join(' ').trim();
    if (cmd === '/exit' || cmd === '/quit') { rl.close(); return; }
    if (cmd === '/logout') { await serverLogout(); clearSession(); console.log('Logout ho gaya.'); rl.close(); return; }
    if (cmd === '/whoami') {
      console.log(`User: ${USER_ID}`);
      console.log(`Provider filter: ${PROVIDER || 'koi nahi (sab providers)'}`);
      console.log(`Model: ${MODEL}`);
    }
    else if (cmd === '/autoswitch') {
      MODEL = 'auto';
      console.log('Auto rotation par wapas aa gaye — rotation ' + (PROVIDER ? `sirf ${PROVIDER} ke models me` : 'sab providers par') + ' chalegi.');
    }
    else if (cmd === '/help') { console.log(HELP_TEXT); }
    else if (cmd === '/clear') { messages = [buildSystemMessage()]; clearChatHistory(process.cwd()); console.log('Nayi chat shuru — saved chat history saaf ho gayi, project memory saved hai (/memory se dekho).'); }
    else if (cmd === '/memory') { console.log(formatMemory(projectMemory)); }
    else if (cmd === '/remember') {
      if (!arg) { console.log('Usage: /remember <fact>  (jaise: /remember mushroom chamber me DHT22 D2 par hai)'); }
      else {
        projectMemory = addFact(projectMemory, arg);
        saveMemory();
        console.log('Yaad rakh liya: ' + arg);
      }
    }
    else if (cmd === '/ss') {
      skipClipboardCheck = true;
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
      const skipped = pendingScreenshots.length;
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
          messages.push({ role: 'user', content: `File ${arg} ka content:\n${shown}` });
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
    else if (cmd === '/provider') {
      const list = await showModels();
      const configured = [...new Set(list.map(m => m.provider))];
      if (arg === 'list' || !arg) {
        console.log('Configure hue providers: ' + (configured.join(', ') || 'koi nahi'));
        console.log('Current filter: ' + (PROVIDER || 'koi nahi (sab providers, auto rotation)'));
        if (!arg) console.log('Use karo: /provider <name>  |  /provider auto  |  /provider list');
      } else if (arg === 'auto' || arg === 'all') {
        PROVIDER = null;
        MODEL = 'auto';
        console.log('Provider filter hat gaya — ab sab providers par auto rotation chalegi.');
      } else if (!configured.includes(arg)) {
        console.log(`Provider "${arg}" configure nahi hai — uski KEYS Azure ke Environment variables me add karo, koi code change nahi chahiye.`);
        console.log('Configure hue providers: ' + (configured.join(', ') || 'koi nahi'));
        console.log('Filter nahi badla — pehle wala filter hi chal raha hai.');
      } else {
        PROVIDER = arg;
        MODEL = 'auto';
        console.log(`Provider filter lag gaya: ${arg} — ab rotation sirf isi provider ke models me hogi.`);
      }
    }
    else if (cmd === '/model') {
      if (arg === 'auto') {
        MODEL = 'auto';
        console.log('Model wapas auto ho gaya — rotation ' + (PROVIDER ? `sirf ${PROVIDER} ke models me` : 'sab providers par') + ' chalegi.');
        if (showPrompt) safePrompt();
        return;
      }
      const list = await showModels();
      if (!arg) { console.log('Badalne ke liye: /model <name> ya /model <number>  (wapas auto ke liye: /model auto)'); }
      else {
        let picked = null;
        if (/^\d+$/.test(arg)) picked = list[parseInt(arg, 10) - 1];
        else picked = list.find(m => m.model === arg);
        if (!picked) console.log(`Model "${arg}" nahi mila.`);
        // Specific choice: provider filter is choice par ignore hota hai —
        // is model ki failure par chupchaap dusra model nahi aayega.
        else { MODEL = picked.model; console.log(`Model badal gaya: ${picked.provider}/${picked.model} (specific — fail hone par auto switch nahi hoga)`); }
      }
    }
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
    if (showPrompt) { if (!skipClipboardCheck) await checkClipboardOnce(); safePrompt(); }
    return;
  }

  if (text.toLowerCase() === 'exit' || text.toLowerCase() === 'quit') { rl.close(); return; }
  if (!text) { if (showPrompt) safePrompt(); return; }
  // Memory: user ne kya bola, usse task/todo/fact nikaalo (local, koi AI call nahi).
  projectMemory = extractFromUserMessage(projectMemory, text);
  // Screenshots: background polling se queue pehle se bhari hoti hai.
  // Bhejne se pehle ek aakhiri check bhi karo, taaki abhi-abhi li gayi
  // screenshot (poll se pehle wali) bhi pakdi jaye. Sab pending
  // screenshots ek hi message me, order ke saath attach hoti hain —
  // server inhe sirf vision model ko bhejta hai, text-only ko kabhi nahi.
  await checkClipboardOnce();
  let attachedCount = 0;
  if (pendingScreenshots.length) {
    attachedCount = pendingScreenshots.length;
    messages.push({ role: 'user', content: buildImageMessageContent(text, pendingScreenshots) });
    pendingScreenshots = [];
    clipboardFullWarned = false;
    console.log(`${attachedCount} screenshot(s) is message ke saath attach kar raha hoon — request sirf vision model ko jayegi.`);
  } else {
    messages.push({ role: 'user', content: text });
  }
  // User ka message turant disk par — jawab aane se pehle terminal band
  // ho jaye to bhi chat me ye message yaad rahega.
  persistChat();
  let aiReply = '';
  try {
    for (let round = 0; round < 10; round++) {
      const msg = await callServer(messages);
      messages.push(msg);
      if (!msg.tool_calls) { aiReply = String(msg.content || ''); console.log('\nAI:', msg.content, '\n'); break; }
      for (const tc of msg.tool_calls) {
        const targs = JSON.parse(tc.function.arguments || '{}');
        if (tc.function.name === 'read_file') console.log(`→ reading ${targs.path}`);
        else if (tc.function.name === 'write_file') console.log(`→ writing ${targs.path}`);
        else if (tc.function.name === 'list_files') console.log(`→ listing ${targs.dir || '.'}`);
        else if (tc.function.name === 'run_command') console.log(`→ running ${String(targs.command || '').slice(0, 80)}`);
        else console.log(`→ ${tc.function.name}`);
        const out = await runTool(tc.function.name, targs);
        // Memory: files + errors track karo, taaki agli baar yaad rahe.
        if (tc.function.name === 'read_file' && targs.path) projectMemory = recordFile(projectMemory, 'read', targs.path);
        if (tc.function.name === 'write_file' && targs.path) projectMemory = recordFile(projectMemory, 'written', targs.path);
        if (String(out).startsWith('Error:')) projectMemory = recordError(projectMemory, String(out));
        messages.push({ role: 'tool', tool_call_id: tc.id, content: String(out) });
      }
      if (round === 9) { aiReply = '10 round ho gaye, ruk raha hoon.'; console.log('\nAI: 10 round ho gaye, ruk raha hoon.\n'); }
    }
  } catch (e) {
    // 401 = session kick (doosri login) ya logout — auto-retry kabhi nahi,
    // seedha ID prompt par wapas jao. Baaki errors sirf dikhao.
    if (e.status === 401 && state === 'chat') { sessionKicked(); return; }
    console.log('Error:', e.message);
    projectMemory = recordError(projectMemory, e.message);
  }
  // Screenshots history me dobara mat bhejo — pehli baar use ho chuki hain,
  // baad ke har turn me wahi images phir se bhejna token + body limit khayega.
  if (attachedCount) messages = stripImagesFromMessages(messages);
  // Turn khatam: memory me save karo (turn + screenshot summary, cap ke saath).
  projectMemory = recordTurn(projectMemory, text, aiReply);
  if (attachedCount) projectMemory = recordScreenshot(projectMemory, attachedCount > 1 ? `${text} [${attachedCount} screenshots]` : text);
  saveMemory();
  persistChat();
  if (showPrompt) { await checkClipboardOnce(); safePrompt(); }
}

// Login complete hone par chat shuru karo (boot me aayi lines bhi drain karo).
async function startChat() {
  state = 'chat';
  // Memory reload karo (login ke dauraan cwd to nahi badla, par safe raho)
  // aur system message me context block ke saath chat shuru karo.
  projectMemory = loadProjectMemory(process.cwd());
  SYSTEM_MSG = buildSystemMessage();
  // Pichli chat restore karo — terminal band/delete karke dobara khola ho
  // to bhi wahi chat aage badhegi, AI ko pura context milega.
  const restoredChat = loadChatHistory(process.cwd());
  messages = [SYSTEM_MSG, ...restoredChat];
  console.log(`dhanda shuru (user: ${USER_ID}, default model: auto = pehla available provider). Chat me /help likh ke shortcuts dekho. Nikalne ke liye: /exit`);
  console.log(`Working directory: ${process.cwd()}`);
  if (restoredChat.length) console.log(`Pichli chat restore ho gayi (${restoredChat.length} messages) — wahi se aage badho, nayi chat ke liye /clear likho.`);
  if (projectMemory.task) console.log(`Continuing: ${projectMemory.task}`);
  else if (projectMemory.facts.length || projectMemory.filesRead.length || projectMemory.filesWritten.length) console.log(`Project memory loaded (${projectMemory.projectName}) — /memory se dekho kya yaad hai.`);
  const queued = queuedLines.splice(0);
  for (const l of queued) await processChatLine(l, false);
  rl.setPrompt('dhanda> ');
  await checkClipboardOnce();
  startClipboardPolling();
  safePrompt();
}

// Band hote waqt memory save karo — har turn par pehle se save hoti hai,
// ye sirf safety net hai (jaise /exit ke turant baad).
rl.on('close', () => { stopClipboardPolling(); saveMemory(); persistChat(); });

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
      } else if (me.status === 401) {
        // Kick ya logout — purana local session saaf karo, message ke saath login prompt.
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
})();
