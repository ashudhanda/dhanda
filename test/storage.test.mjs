// Storage + server fallback tests — koi network nahi.
// Turso backend local libSQL file database par test hota hai (wahi
// client, wahi SQL — sirf URL local hai).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStorage } from '../lib/storage.js';
import { hashPassword, verifyPassword, createSession, validateSession, deleteSessionsForUser } from '../lib/auth.js';
import { serverUrls, fetchWithFallback } from '../lib/server-client.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dhanda-storage-'));

function fileEnv(dir) {
  return {
    DHANDA_USERS_FILE: path.join(dir, 'users.json'),
    DHANDA_SESSIONS_FILE: path.join(dir, 'sessions.json'),
    DHANDA_ACCESS_FILE: path.join(dir, 'user-access.json'),
  };
}

async function exerciseStorage(storage) {
  await storage.init();
  assert.deepEqual(await storage.loadUsers(), {});
  await storage.saveUsers({ ashu: hashPassword('secret1'), abhishek: hashPassword('secret2') });
  const users = await storage.loadUsers();
  assert.deepEqual(Object.keys(users).sort(), ['abhishek', 'ashu']);
  assert.equal(verifyPassword('secret1', users.ashu), true);
  assert.equal(verifyPassword('wrong', users.ashu), false);

  const sessions = {};
  const token = createSession(sessions, 'ashu');
  sessions.expired = { userId: 'ashu', expiresAt: Date.now() - 1000 };
  await storage.saveSessions(sessions);
  const loaded = await storage.loadSessions();
  assert.equal(validateSession(loaded, token), 'ashu');
  assert.equal(loaded.expired, undefined); // expired session prune hota hai
  assert.equal(deleteSessionsForUser(loaded, 'ashu'), 1);
  await storage.saveSessions(loaded);
  assert.deepEqual(await storage.loadSessions(), {});

  await storage.saveAccess({ abhishek: ['groq', 'meta'] });
  assert.deepEqual(await storage.loadAccess(), { abhishek: ['groq', 'meta'] });
  await storage.saveAccess({});
  assert.deepEqual(await storage.loadAccess(), {});

  // withLock ke andar read/modify/write serialize hota hai.
  await storage.withLock(async () => {
    const current = await storage.loadUsers();
    await storage.saveUsers({ ...current, adarsh: hashPassword('secret3') });
  });
  assert.deepEqual(Object.keys(await storage.loadUsers()).sort(), ['abhishek', 'adarsh', 'ashu']);
}

test('file storage: users/sessions/access round-trip', async () => {
  const dir = tempDir();
  const storage = createStorage(fileEnv(dir));
  assert.equal(storage.kind, 'file');
  await exerciseStorage(storage);
});

test('turso storage: wahi round-trip local libSQL database par', async () => {
  const dir = tempDir();
  const storage = createStorage({ ...fileEnv(dir), TURSO_DATABASE_URL: 'file:' + path.join(dir, 'test.db') });
  assert.equal(storage.kind, 'turso');
  await exerciseStorage(storage);
});

test('turso migration: khaali database me purani users.json import hoti hai', async () => {
  const dir = tempDir();
  const env = fileEnv(dir);
  fs.writeFileSync(env.DHANDA_USERS_FILE, JSON.stringify({ ashu: hashPassword('purana') }));
  fs.writeFileSync(env.DHANDA_ACCESS_FILE, JSON.stringify({ ashu: ['meta'] }));
  const storage = createStorage({ ...env, TURSO_DATABASE_URL: 'file:' + path.join(dir, 'mig.db') });
  await storage.init();
  const users = await storage.loadUsers();
  assert.equal(verifyPassword('purana', users.ashu), true);
  assert.deepEqual(await storage.loadAccess(), { ashu: ['meta'] });
});

test('serverUrls: list env jeetta hai, phir single, phir defaults', () => {
  assert.deepEqual(
    serverUrls({ DHANDA_SERVER_URLS: 'https://a.example/, https://b.example' }, ['https://d.example']),
    ['https://a.example', 'https://b.example'],
  );
  assert.deepEqual(serverUrls({ DHANDA_SERVER_URL: 'https://x.example/' }, ['https://d.example']), ['https://x.example']);
  assert.deepEqual(serverUrls({}, ['https://d.example/']), ['https://d.example']);
});

test('fetchWithFallback: primary down ho to backup jawab deta hai', async () => {
  const stub = async (url) => {
    if (url.startsWith('https://primary')) throw new Error('network down');
    return { status: 200, ok: true };
  };
  const { res, server } = await fetchWithFallback(['https://primary.example', 'https://backup.example'], '/me', {}, stub);
  assert.equal(res.status, 200);
  assert.equal(server, 'https://backup.example');
});

test('fetchWithFallback: 5xx par fallback, 401 par nahi', async () => {
  const stub503 = async (url) => ({ status: url.startsWith('https://primary') ? 503 : 200, ok: false });
  const r1 = await fetchWithFallback(['https://primary.example', 'https://backup.example'], '/chat', {}, stub503);
  assert.equal(r1.server, 'https://backup.example');

  let backupCalled = false;
  const stub401 = async (url) => {
    if (url.startsWith('https://backup')) backupCalled = true;
    return { status: 401, ok: false };
  };
  const r2 = await fetchWithFallback(['https://primary.example', 'https://backup.example'], '/chat', {}, stub401);
  assert.equal(r2.res.status, 401);
  assert.equal(backupCalled, false);
});

test('fetchWithFallback: sab fail hon to error throw hota hai', async () => {
  const stub = async () => { throw new Error('down'); };
  await assert.rejects(fetchWithFallback(['https://a.example', 'https://b.example'], '/me', {}, stub), /down/);
});
