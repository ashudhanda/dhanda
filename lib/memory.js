// Project memory — dhanda ko yaad rahe user kis project par kya kar raha hai.
//
// SIRF is PC par rehta hai (~/.dhanda/memory/), kabhi repo me nahi,
// kabhi server par save nahi hota. Server ko sirf wahi jata hai jo
// normal chat history me pehle se jata hai (system message me chhota
// context block + last turns). Koi extra AI call nahi — extraction
// local, rule-based hai, taaki har turn par cost na badhe.
//
// Key: working directory (cwd) — project badlo to context badal jata hai.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Caps — memory kabhi token budget na khaye. Ye numbers hi budget hain.
export const MAX_FACTS = 10;
export const MAX_TODOS = 10;
export const MAX_FILES = 10;
export const MAX_SCREENSHOTS = 3;
export const MAX_RECENT_TURNS = 6;
export const MAX_TASK_CHARS = 200;
export const MAX_FACT_CHARS = 200;
export const MAX_ERROR_CHARS = 500;
export const MAX_TURN_CHARS = 300;

const MEMORY_DIR_NAME = 'memory';

function truncate(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? clean.slice(0, maxChars) + '…' : clean;
}

function dedupAppend(list, item, maxItems) {
  const clean = truncate(item, MAX_FACT_CHARS);
  if (!clean) return list;
  const next = list.filter((entry) => entry !== clean);
  next.push(clean);
  return next.slice(-maxItems);
}

export function memoryFilePath(cwd, homeDir = os.homedir()) {
  const projectName = path.basename(path.resolve(cwd)) || 'project';
  const safeName = projectName.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40) || 'project';
  const cwdHash = crypto.createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
  return path.join(homeDir, '.dhanda', MEMORY_DIR_NAME, `${safeName}-${cwdHash}.json`);
}

export function createEmptyMemory(cwd) {
  return {
    version: 1,
    cwd: path.resolve(cwd),
    projectName: path.basename(path.resolve(cwd)) || 'project',
    task: '',
    updatedAt: new Date().toISOString(),
    facts: [],
    todos: [],
    filesRead: [],
    filesWritten: [],
    lastError: '',
    screenshots: [],
    recentTurns: [],
  };
}

// Trimmed copy wapas do — kabhi bhi unbounded data save mat karo.
export function trimMemory(memory) {
  return {
    ...memory,
    task: truncate(memory.task || '', MAX_TASK_CHARS),
    facts: (memory.facts || []).slice(-MAX_FACTS),
    todos: (memory.todos || []).slice(-MAX_TODOS),
    filesRead: (memory.filesRead || []).slice(-MAX_FILES),
    filesWritten: (memory.filesWritten || []).slice(-MAX_FILES),
    lastError: truncate(memory.lastError || '', MAX_ERROR_CHARS),
    screenshots: (memory.screenshots || []).slice(-MAX_SCREENSHOTS),
    recentTurns: (memory.recentTurns || []).slice(-MAX_RECENT_TURNS).map((turn) => ({
      at: turn.at || '',
      user: truncate(turn.user || '', MAX_TURN_CHARS),
      ai: truncate(turn.ai || '', MAX_TURN_CHARS),
    })),
  };
}

export function loadProjectMemory(cwd, homeDir = os.homedir()) {
  const empty = createEmptyMemory(cwd);
  try {
    const raw = fs.readFileSync(memoryFilePath(cwd, homeDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return empty;
    // Saved file jeetta hai, par missing keys ke liye empty defaults rakho.
    return trimMemory({ ...empty, ...parsed, cwd: empty.cwd, projectName: empty.projectName });
  } catch {
    return empty;
  }
}

// Sync write — file chhota hai, aur exit par bhi save hona chahiye.
// Kabhi throw mat karo: memory fail ho to chat nahi rukni chahiye.
export function saveProjectMemory(memory, homeDir = os.homedir()) {
  try {
    const trimmed = trimMemory({ ...memory, updatedAt: new Date().toISOString() });
    const filePath = memoryFilePath(trimmed.cwd, homeDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(trimmed, null, 2));
    return true;
  } catch {
    return false;
  }
}

export function addFact(memory, fact) {
  return { ...memory, facts: dedupAppend(memory.facts || [], fact, MAX_FACTS) };
}

export function addTodo(memory, todo) {
  return { ...memory, todos: dedupAppend(memory.todos || [], todo, MAX_TODOS) };
}

export function recordFile(memory, kind, filePath) {
  const key = kind === 'written' ? 'filesWritten' : 'filesRead';
  return { ...memory, [key]: dedupAppend(memory[key] || [], filePath, MAX_FILES) };
}

export function recordError(memory, errorText) {
  return { ...memory, lastError: truncate(errorText, MAX_ERROR_CHARS) };
}

export function recordScreenshot(memory, summary) {
  const entry = { at: new Date().toISOString(), summary: truncate(summary, 120) };
  return { ...memory, screenshots: [...(memory.screenshots || []), entry].slice(-MAX_SCREENSHOTS) };
}

export function recordTurn(memory, userText, aiText) {
  const turn = { at: new Date().toISOString(), user: userText || '', ai: aiText || '' };
  const recentTurns = [...(memory.recentTurns || []), turn].slice(-MAX_RECENT_TURNS);
  return { ...memory, recentTurns };
}

// Task nikaalo — sirf tab jab task abhi khaali ho, ya user saaf bole.
// "remember" / sawal / chhoti baat task nahi banti.
const TASK_VERBS = ['fix', 'build', 'make', 'add', 'create', 'update', 'change', 'implement', 'debug', 'write', 'refactor', 'test', 'install', 'setup', 'remove', 'delete', 'move', 'rename', 'deploy', 'upload'];

export function updateTaskFromMessage(memory, text) {
  const clean = String(text || '').trim();
  if (!clean) return memory;
  const workingOn = clean.match(/working on\s+(.+)/i);
  const taskIs = clean.match(/^(?:task|goal)\s*[:\-]\s*(.+)/i);
  const stated = (workingOn && workingOn[1]) || (taskIs && taskIs[1]);
  if (stated) return { ...memory, task: truncate(stated, MAX_TASK_CHARS) };
  if (memory.task) return memory;
  const firstLine = clean.split('\n')[0];
  const lower = firstLine.toLowerCase();
  const looksLikeTask = firstLine.length >= 12 && TASK_VERBS.some((verb) => lower.includes(verb));
  if (!looksLikeTask) return memory;
  return { ...memory, task: truncate(firstLine, MAX_TASK_CHARS) };
}

// User message se local extraction: todo + "remember that" fact.
// Koi AI call nahi — sirf saaf patterns.
export function extractFromUserMessage(memory, text) {
  let next = updateTaskFromMessage(memory, text);
  const clean = String(text || '').trim();
  const rememberMatch = clean.match(/^remember (?:that\s+)?(.+)/i) || clean.match(/^note\s*:\s*(.+)/i);
  if (rememberMatch) next = addFact(next, rememberMatch[1]);
  for (const line of clean.split('\n')) {
    const todoMatch = line.trim().match(/^(?:todo|to-do)\s*[:\-]\s*(.+)/i);
    if (todoMatch) next = addTodo(next, todoMatch[1]);
  }
  return next;
}

// System message me daalne wala chhota block. Khaali ho to '' — token waste nahi.
export function buildMemoryBlock(memory) {
  if (!memory) return '';
  const lines = [];
  if (memory.task) lines.push(`Current task: ${memory.task}`);
  if (memory.facts && memory.facts.length) lines.push(`Facts: ${memory.facts.slice(-5).join(' | ')}`);
  if (memory.todos && memory.todos.length) lines.push(`Open todos: ${memory.todos.slice(-5).join(' | ')}`);
  if (memory.filesRead && memory.filesRead.length) lines.push(`Files read: ${memory.filesRead.slice(-5).join(', ')}`);
  if (memory.filesWritten && memory.filesWritten.length) lines.push(`Files written: ${memory.filesWritten.slice(-5).join(', ')}`);
  if (memory.lastError) lines.push(`Last error: ${memory.lastError}`);
  if (memory.screenshots && memory.screenshots.length) {
    lines.push(`Recent screenshots: ${memory.screenshots.map((s) => s.summary).join(' | ')}`);
  }
  if (memory.recentTurns && memory.recentTurns.length) {
    const recent = memory.recentTurns.slice(-3).map((t) => `User: ${truncate(t.user, 120)} => AI: ${truncate(t.ai, 120)}`).join('\n');
    lines.push(`Recent turns:\n${recent}`);
  }
  if (!lines.length) return '';
  return `\n\n[Project memory — ${memory.projectName}, saved on this PC only. User ne pehle ye bataya/kiya tha, isliye dobara mat poochho:]\n${lines.join('\n')}`;
}

// /memory command ka human-readable output.
export function formatMemory(memory) {
  const lines = [
    `Project: ${memory.projectName} (${memory.cwd})`,
    `Task: ${memory.task || '(koi task save nahi hai)'}`,
    `Facts: ${memory.facts.length ? memory.facts.join(' | ') : '(koi nahi)'}`,
    `Open todos: ${memory.todos.length ? memory.todos.join(' | ') : '(koi nahi)'}`,
    `Files read: ${memory.filesRead.length ? memory.filesRead.join(', ') : '(koi nahi)'}`,
    `Files written: ${memory.filesWritten.length ? memory.filesWritten.join(', ') : '(koi nahi)'}`,
    `Last error: ${memory.lastError || '(koi nahi)'}`,
    `Screenshots: ${memory.screenshots.length ? memory.screenshots.map((s) => s.summary).join(' | ') : '(koi nahi)'}`,
    `Last updated: ${memory.updatedAt || '(unknown)'}`,
    'Memory sirf is PC par ~/.dhanda/memory/ me hai — server par save nahi hoti.',
  ];
  return lines.join('\n');
}
