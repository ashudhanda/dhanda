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
  const clean = stripImagesFromMessages(Array.isArray(messages) ? messages : [])
    .filter((msg) => msg && ['user', 'assistant', 'tool'].includes(msg.role))
    .map((msg) => {
      const out = { role: msg.role, content: String(msg.content || '').slice(0, MAX_MESSAGE_CHARS) };
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) out.tool_calls = msg.tool_calls;
      if (msg.role === 'tool' && msg.tool_call_id) out.tool_call_id = msg.tool_call_id;
      return out;
    })
    .filter((msg) => msg.content || msg.tool_calls);
  let trimmed = clean.slice(-MAX_HISTORY_MESSAGES);
  while (trimmed.length && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
  while (trimmed.length > 2 && JSON.stringify(trimmed).length > MAX_HISTORY_CHARS) {
    trimmed = trimmed.slice(1);
    while (trimmed.length && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
  }
  return trimmed;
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
