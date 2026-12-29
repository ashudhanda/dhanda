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
import { serverUrls, namedServers, pickServer, shouldFailover, fetchWithFallback } from '../lib/server-client.js';
import { DEFAULT_SERVERS } from '../lib/defaults.js';
import { repairToolTranscript, sanitizeHistory } from '../lib/chat-history.js';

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
  await storage.saveUsers({ admin: hashPassword('secret1'), user1: hashPassword('secret2') });
  const users = await storage.loadUsers();
  assert.deepEqual(Object.keys(users).sort(), ['admin', 'user1']);
  assert.equal(verifyPassword('secret1', users.admin), true);
  assert.equal(verifyPassword('wrong', users.admin), false);

  const sessions = {};
  const token = createSession(sessions, 'admin');
  sessions.expired = { userId: 'admin', expiresAt: Date.now() - 1000 };
  await storage.saveSessions(sessions);
  const loaded = await storage.loadSessions();
  assert.equal(validateSession(loaded, token), 'admin');
  assert.equal(loaded.expired, undefined); // expired session prune hota hai
  assert.equal(deleteSessionsForUser(loaded, 'admin'), 1);
  await storage.saveSessions(loaded);
  assert.deepEqual(await storage.loadSessions(), {});

  await storage.saveAccess({ user1: ['groq', 'meta'] });
  assert.deepEqual(await storage.loadAccess(), { user1: ['groq', 'meta'] });
  await storage.saveAccess({});
  assert.deepEqual(await storage.loadAccess(), {});

  // withLock ke andar read/modify/write serialize hota hai.
  await storage.withLock(async () => {
    const current = await storage.loadUsers();
    await storage.saveUsers({ ...current, user2: hashPassword('secret3') });
  });
  assert.deepEqual(Object.keys(await storage.loadUsers()).sort(), ['admin', 'user1', 'user2']);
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
  fs.writeFileSync(env.DHANDA_USERS_FILE, JSON.stringify({ admin: hashPassword('purana') }));
  fs.writeFileSync(env.DHANDA_ACCESS_FILE, JSON.stringify({ admin: ['meta'] }));
  const storage = createStorage({ ...env, TURSO_DATABASE_URL: 'file:' + path.join(dir, 'mig.db') });
  await storage.init();
  const users = await storage.loadUsers();
  assert.equal(verifyPassword('purana', users.admin), true);
  assert.deepEqual(await storage.loadAccess(), { admin: ['meta'] });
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

test('defaults: azure, render, aditiweb — teen server naam ke saath', () => {
  assert.deepEqual(DEFAULT_SERVERS.map(s => s.name), ['azure', 'render', 'aditiweb']);
  assert.ok(DEFAULT_SERVERS[2].url.includes('api.aditiweb.tech'));
});

test('namedServers/pickServer: naam, number aur env override', () => {
  const servers = namedServers({}, DEFAULT_SERVERS);
  assert.equal(pickServer('render', servers).label, 'Render');
  assert.equal(pickServer('1', servers).name, 'azure');
  assert.equal(pickServer('2', servers).name, 'render');
  assert.equal(pickServer('3', servers).name, 'aditiweb');
  assert.equal(pickServer('nope', servers), null);
  assert.equal(pickServer('4', servers), null);
  const custom = namedServers({ DHANDA_SERVER_URL: 'https://x.example/' }, DEFAULT_SERVERS);
  assert.deepEqual(custom.map(s => s.name), ['server1']);
  const known = namedServers({ DHANDA_SERVER_URLS: DEFAULT_SERVERS[1].url }, DEFAULT_SERVERS);
  assert.equal(known[0].name, 'render');
});

test('shouldFailover: sirf 5xx, 4xx/429 par nahi', () => {
  assert.equal(shouldFailover(500), true);
  assert.equal(shouldFailover(503), true);
  for (const s of [200, 400, 401, 403, 404, 429]) assert.equal(shouldFailover(s), false);
});

test('fetchWithFallback: 429 par doosra server try nahi hota', async () => {
  let calls = 0;
  const stub = async () => { calls++; return { status: 429, ok: false }; };
  const { res } = await fetchWithFallback(['https://a.example', 'https://b.example'], '/chat', {}, stub);
  assert.equal(res.status, 429);
  assert.equal(calls, 1);
});

test('fetchWithFallback: har attempt ki alag timeout ghadi', async () => {
  const signals = [];
  const stub = async (url, options) => {
    signals.push(options.signal);
    if (url.startsWith('https://a')) throw new Error('timeout');
    return { status: 200, ok: true };
  };
  const { server } = await fetchWithFallback(
    ['https://a.example', 'https://b.example'], '/me', { timeoutMs: 60_000 }, stub);
  assert.equal(server, 'https://b.example');
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[1].aborted, false);
});

test('repairToolTranscript: orphan tool_call chat ko atakata nahi', () => {
  const poisoned = [
    { role: 'user', content: 'file banao' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'write_file' } }] },
    { role: 'user', content: 'aur batao' },
  ];
  assert.deepEqual(repairToolTranscript(poisoned), [poisoned[0], poisoned[2]]);
  const withText = repairToolTranscript([
    { role: 'assistant', content: 'likh raha hoon', tool_calls: [{ id: 'c1', function: { name: 'write_file' } }] },
  ]);
  assert.deepEqual(withText, [{ role: 'assistant', content: 'likh raha hoon' }]);
  const complete = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'tool', tool_call_id: 'stray', content: 'bina maange' },
  ];
  assert.deepEqual(repairToolTranscript(complete), [complete[0], complete[1]]);
  const saved = sanitizeHistory([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c9', function: { name: 'read_file' } }] },
  ]);
  assert.deepEqual(saved, [{ role: 'user', content: 'hi' }]);
});

test('health route: GET aur HEAD / dono 200, protected route bina token 401', { timeout: 10_000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = tempDir();
  const env = {
    ...process.env, PORT: '0',
    DHANDA_USERS_FILE: path.join(dir, 'users.json'),
    DHANDA_SESSIONS_FILE: path.join(dir, 'sessions.json'),
    DHANDA_ACCESS_FILE: path.join(dir, 'user-access.json'),
  };
  delete env.TURSO_DATABASE_URL;
  delete env.TURSO_AUTH_TOKEN;
  const server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server.js')], { cwd: dir, env });
  t.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  let out = '';
  server.stdout.on('data', d => { out += d; });
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    port = Number(out.match(/port (\d+)/)?.[1]);
    if (!port) await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(port, out);
  const base = `http://127.0.0.1:${port}`;
  const get = await fetch(base + '/');
  assert.equal(get.status, 200);
  assert.equal((await get.json()).ok, true);
  const head = await fetch(base + '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const me = await fetch(base + '/me');
  assert.equal(me.status, 401);
});
