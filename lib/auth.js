// Per-user auth — zero dependency, Node ke built-in crypto se.
// Password kabhi plain text me save nahi hota: sirf scrypt hash + salt save hota hai.
// Session token 30 din ka hota hai, file me save hota hai taaki server restart par bhi chale.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const SESSION_DAYS = 30;

// Login and the admin CLI can update auth files in separate processes.
// Keep each read/modify/write sequence under the same short-lived lock.
export async function withAuthLock(usersFile, update) {
  const lockPath = usersFile + '.lock';
  const deadline = Date.now() + 5_000;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        const busy = new Error('Auth files busy hain — thodi der baad try karo.');
        busy.status = 503;
        throw busy;
      }
      await delay(25);
    }
  }
  try {
    return await update();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lockPath);
  }
}

function saveJson(file, value) {
  const tempFile = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tempFile, file);
  } finally {
    fs.rmSync(tempFile, { force: true });
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [, salt, hash] = String(stored).split(':');
    const test = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
  } catch {
    return false;
  }
}

export function loadUsers(path) {
  try {
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function saveUsers(path, users) {
  saveJson(path, users);
}

export function loadSessions(path) {
  try {
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    const now = Date.now();
    for (const [t, v] of Object.entries(data)) {
      if (!v || !v.expiresAt || v.expiresAt < now) delete data[t];
    }
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function saveSessions(path, sessions) {
  saveJson(path, sessions);
}

export function createSession(sessions, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions[token] = { userId, expiresAt: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000 };
  return token;
}

// Strict single session: is user ke saare purane tokens hata do.
// Naya login purani jagah ko kick karta hai (block nahi — purana PC crash
// hua ho to asli user lockout na ho).
export function deleteSessionsForUser(sessions, userId) {
  let n = 0;
  for (const [t, v] of Object.entries(sessions)) {
    if (v && v.userId === userId) { delete sessions[t]; n++; }
  }
  return n;
}

export function deleteSession(sessions, token) {
  if (sessions[token]) { delete sessions[token]; return true; }
  return false;
}

export function validateSession(sessions, token) {
  const s = sessions[token];
  if (!s || s.expiresAt < Date.now()) return null;
  return s.userId;
}

// Per-user provider access: {"userId": ["groq", "openrouter"]}.
// Sirf provider ids hote hain — keys kabhi is file me nahi.
// Galat shape ho to us entry ko ignore karo (kabhi crash mat karo).
export function loadAccess(path) {
  try {
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    return Object.fromEntries(Object.entries(data)
      .filter(([, grants]) => Array.isArray(grants))
      .map(([user, grants]) => [user, grants.filter(g => typeof g === 'string' && g.trim()).map(g => g.trim())]));
  } catch {
    return {};
  }
}

export function saveAccess(path, access) {
  saveJson(path, access);
}
