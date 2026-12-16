// Chat history persistence — terminal band/delete ho jaye to bhi chat yaad rahe.
//
// Har project (cwd) ki chat sirf is PC par ~/.dhanda/chats/ me save hoti hai,
// har message ke baad. Dhanda dobara kholo usi directory me to pichli chat
// wapas load ho jati hai — AI ko pura context milta hai, user ko dobara
// sab batana nahi padta. /clear se history saaf hoti hai (nayi chat).
//
// Screenshots save nahi hoti — image ki jagah sirf note rehta hai, warna
// file phool jayegi aur har request me images dobara jayengi.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { stripImagesFromMessages } from './clipboard.js';

// Caps — history kabhi token budget ya server body limit na khaye.
export const MAX_HISTORY_MESSAGES = 120;
export const MAX_HISTORY_CHARS = 200_000;
export const MAX_MESSAGE_CHARS = 8_000;

export function chatHistoryFilePath(cwd, homeDir = os.homedir()) {
  const projectName = path.basename(path.resolve(cwd)) || 'project';
  const safeName = projectName.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40) || 'project';
  const cwdHash = crypto.createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
  return path.join(homeDir, '.dhanda', 'chats', `${safeName}-${cwdHash}.json`);
}

// Save karne layak saaf copy: system message hatao (har baar fresh banta hai),
// images strip karo, har message cap karo, purane messages drop karo.
// History hamesha user message se shuru ho — beech se kata tool message
// orphan ho jayega aur provider error dega.
export function sanitizeHistory(messages) {
  const history = Array.isArray(messages) ? messages : [];
  const clean = stripImagesFromMessages(history.filter((msg) => msg && ['user', 'assistant', 'tool'].includes(msg.role)))
    .map((msg) => {
      const out = { role: msg.role, content: String(msg.content || '').slice(0, MAX_MESSAGE_CHARS) };
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) out.tool_calls = msg.tool_calls;
      if (msg.role === 'tool' && msg.tool_call_id) out.tool_call_id = msg.tool_call_id;
      return out;
    })
    .filter((msg) => msg.content || msg.tool_calls);
  const recent = [];
  let count = 0;
  let size = 2; // JSON array brackets
  let end = clean.length;
  for (let start = end - 1; start >= 0; start--) {
    if (clean[start].role !== 'user') continue;
    let turn = clean.slice(start, end);
    let turnSize = JSON.stringify(turn).length - 2;
    if (!count && (turn.length > MAX_HISTORY_MESSAGES || size + turnSize > MAX_HISTORY_CHARS)) {
      // A large tool call may include an entire file write. Keep the prompt
      // and final reply if its tool transcript cannot fit in history.
      const final = turn.at(-1);
      turn = final.role === 'assistant' && !final.tool_calls ? [turn[0], final] : [turn[0]];
      turnSize = JSON.stringify(turn).length - 2;
    }
    if (count + turn.length > MAX_HISTORY_MESSAGES || size + turnSize + (count ? 1 : 0) > MAX_HISTORY_CHARS) break;
    size += turnSize + (count ? 1 : 0);
    count += turn.length;
    recent.push(turn);
    end = start;
  }
  return recent.reverse().flat();
}

export function loadChatHistory(cwd, homeDir = os.homedir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(chatHistoryFilePath(cwd, homeDir), 'utf8'));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages)) return [];
    return sanitizeHistory(parsed.messages);
  } catch {
    return [];
  }
}

// Atomic-ish write: pehle temp file, phir rename — terminal beech me
// band ho jaye to purani history kharab nahi hogi. Kabhi throw nahi.
export function saveChatHistory(cwd, messages, homeDir = os.homedir()) {
  try {
    const filePath = chatHistoryFilePath(cwd, homeDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = JSON.stringify({ version: 1, cwd: path.resolve(cwd), updatedAt: new Date().toISOString(), messages: sanitizeHistory(messages) }, null, 2);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, payload);
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

export function clearChatHistory(cwd, homeDir = os.homedir()) {
  try {
    fs.unlinkSync(chatHistoryFilePath(cwd, homeDir));
    return true;
  } catch {
    return false;
  }
}
