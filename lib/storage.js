// Auth storage — users / sessions / access kahan save hote hain.
//
// Do backend hain, env se chunte hain:
//   1. Turso (shared cloud SQLite) — TURSO_DATABASE_URL set ho to.
//      Azure + Render dono server ek hi database padhte hain, isliye
//      ek server band ho to doosra bina data khoye sambhal leta hai.
//      Render free tier ki disk temporary hai — wahan file backend
//      chalega hi nahi, Turso zaroori hai.
//   2. File (users.json / sessions.json / user-access.json) — default.
//      Local dev aur single-server setup ke liye purana behaviour.
//
// Dono backend ek hi shape dete hain jo lib/auth.js ke helpers samajhte
// hain: users = { id: hash }, sessions = { token: {userId, expiresAt} },
// access = { id: [providerIds] }.

import { appendFileSync, readFileSync } from 'node:fs';
import {
  loadUsers as loadUsersFile, saveUsers as saveUsersFile,
  loadSessions as loadSessionsFile, saveSessions as saveSessionsFile,
  loadAccess as loadAccessFile, saveAccess as saveAccessFile,
  withAuthLock,
} from './auth.js';

function fileStorage(env) {
  const usersFile = env.DHANDA_USERS_FILE || './users.json';
  const sessionsFile = env.DHANDA_SESSIONS_FILE || './sessions.json';
  const accessFile = env.DHANDA_ACCESS_FILE || './user-access.json';
  const usageFile = env.DHANDA_USAGE_FILE || './usage.jsonl';
  const usageImagesFile = env.DHANDA_USAGE_IMAGES_FILE || './usage-images.jsonl';
  return {
    kind: 'file',
    async init() {},
    async loadUsers() { return loadUsersFile(usersFile); },
    async saveUsers(users) { saveUsersFile(usersFile, users); },
    async loadSessions() { return loadSessionsFile(sessionsFile); },
    async saveSessions(sessions) { saveSessionsFile(sessionsFile, sessions); },
    async loadAccess() { return loadAccessFile(accessFile); },
    async saveAccess(access) { saveAccessFile(accessFile, access); },
    // Usage analytics: ek line = ek request. Append-only, chat path se
    // kabhi await nahi hota (server background me likhta hai).
    async recordUsage(event) {
      const { images, ...row } = event;
      appendFileSync(usageFile, JSON.stringify(row) + '\n');
      for (const image of images || []) {
        appendFileSync(usageImagesFile,
          JSON.stringify({ ts: event.ts, userId: event.userId, image }) + '\n');
      }
    },
    async loadUserDetail(userId, sinceMs = 0) {
      const events = (await this.loadUsage(sinceMs))
        .filter((e) => e.userId === userId && e.prompt)
        .slice(-100).reverse();
      let images = [];
      try {
        images = readFileSync(usageImagesFile, 'utf8').split('\n')
          .filter(Boolean)
          .map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .filter((r) => r && r.userId === userId && Number(r.ts) >= sinceMs)
          .slice(-60).reverse();
      } catch { /* file na ho to koi screenshot nahi */ }
      return { prompts: events, images };
    },
    async loadUsage(sinceMs = 0) {
      let text;
      try { text = readFileSync(usageFile, 'utf8'); } catch { return []; }
      const out = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e && Number(e.ts) >= sinceMs) out.push(e);
        } catch { /* kharab line ignore karo */ }
      }
      return out;
    },
    withLock(update) { return withAuthLock(usersFile, update); },
  };
}

function tursoStorage(env) {
  const url = String(env.TURSO_DATABASE_URL).trim();
  const authToken = String(env.TURSO_AUTH_TOKEN || '').trim() || undefined;
  let client = null;
  // Ek process ke andar read/modify/write ko serialize karo. Do server
  // (Azure + Render) ek saath likhen to Turso ki transaction atomicity
  // data ko safe rakhti hai — admin operations waise bhi rare hain.
  let chain = Promise.resolve();

  async function db() {
    if (!client) {
      const { createClient } = await import('@libsql/client');
      client = createClient({ url, authToken });
    }
    return client;
  }

  async function replaceAll(statements) {
    const c = await db();
    await c.batch(statements, 'write');
  }

  return {
    kind: 'turso',
    async init() {
      const c = await db();
      await c.batch([
        'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, hash TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)',
        'CREATE TABLE IF NOT EXISTS access (user_id TEXT PRIMARY KEY, grants TEXT NOT NULL)',
      ], 'write');
      // Usage table alag se, try/catch me — analytics ki wajah se server
      // start kabhi fail nahi hona chahiye.
      try {
        await c.execute(`CREATE TABLE IF NOT EXISTS usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
          user_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
          total_tokens INTEGER NOT NULL, estimated INTEGER NOT NULL,
          cost_usd REAL, latency_ms INTEGER NOT NULL,
          image_count INTEGER NOT NULL, retries INTEGER NOT NULL DEFAULT 0, prompt TEXT NOT NULL DEFAULT '', ok INTEGER NOT NULL)`);
        await c.execute('CREATE INDEX IF NOT EXISTS usage_events_ts ON usage_events (ts)');
        await c.execute(`CREATE TABLE IF NOT EXISTS usage_images (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
          user_id TEXT NOT NULL, image TEXT NOT NULL)`);
        await c.execute('CREATE INDEX IF NOT EXISTS usage_images_user_ts ON usage_images (user_id, ts)');
        // Purani table me retries column na ho to jod do (pehle se ho to error ignore).
        await c.execute('ALTER TABLE usage_events ADD COLUMN retries INTEGER NOT NULL DEFAULT 0').catch(() => {});
        await c.execute("ALTER TABLE usage_events ADD COLUMN prompt TEXT NOT NULL DEFAULT ''").catch(() => {});
      } catch (e) {
        console.log('usage table nahi ban payi (analytics band rahegi):', e.message);
      }
      // Pehli baar: database khaali ho aur purani files maujood hon to
      // unka data ek baar import kar do (Azure se migration ka rasta).
      const existing = await this.loadUsers();
      if (!Object.keys(existing).length) {
        const fileUsers = loadUsersFile(env.DHANDA_USERS_FILE || './users.json');
        if (Object.keys(fileUsers).length) {
          await this.saveUsers(fileUsers);
          await this.saveSessions(loadSessionsFile(env.DHANDA_SESSIONS_FILE || './sessions.json'));
          await this.saveAccess(loadAccessFile(env.DHANDA_ACCESS_FILE || './user-access.json'));
          console.log(`Turso migration: ${Object.keys(fileUsers).length} users file se import ho gaye.`);
        }
      }
    },
    async loadUsers() {
      const c = await db();
      const rs = await c.execute('SELECT id, hash FROM users');
      return Object.fromEntries(rs.rows.map(r => [String(r.id), String(r.hash)]));
    },
    async saveUsers(users) {
      const statements = ['DELETE FROM users'];
      for (const [id, hash] of Object.entries(users)) {
        statements.push({ sql: 'INSERT INTO users (id, hash) VALUES (?, ?)', args: [id, String(hash)] });
      }
      await replaceAll(statements);
    },
    async loadSessions() {
      const c = await db();
      const now = Date.now();
      await c.execute({ sql: 'DELETE FROM sessions WHERE expires_at < ?', args: [now] });
      const rs = await c.execute('SELECT token, user_id, expires_at FROM sessions');
      return Object.fromEntries(rs.rows.map(r => [String(r.token), { userId: String(r.user_id), expiresAt: Number(r.expires_at) }]));
    },
    async saveSessions(sessions) {
      const statements = ['DELETE FROM sessions'];
      for (const [token, s] of Object.entries(sessions)) {
        if (!s || !s.userId || !s.expiresAt) continue;
        statements.push({ sql: 'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', args: [token, String(s.userId), Number(s.expiresAt)] });
      }
      await replaceAll(statements);
    },
    async loadAccess() {
      const c = await db();
      const rs = await c.execute('SELECT user_id, grants FROM access');
      const out = {};
      for (const r of rs.rows) {
        try {
          const grants = JSON.parse(String(r.grants));
          if (Array.isArray(grants)) out[String(r.user_id)] = grants.filter(g => typeof g === 'string' && g.trim()).map(g => g.trim());
        } catch { /* galat entry ignore karo, crash kabhi nahi */ }
      }
      return out;
    },
    async saveAccess(access) {
      const statements = ['DELETE FROM access'];
      for (const [id, grants] of Object.entries(access)) {
        if (!Array.isArray(grants)) continue;
        statements.push({ sql: 'INSERT INTO access (user_id, grants) VALUES (?, ?)', args: [id, JSON.stringify(grants)] });
      }
      await replaceAll(statements);
    },
    async recordUsage(event) {
      const c = await db();
      await c.execute({
        sql: `INSERT INTO usage_events (ts, user_id, provider, model, input_tokens,
          output_tokens, total_tokens, estimated, cost_usd, latency_ms, image_count, retries, prompt, ok)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [event.ts, event.userId, event.provider, event.model, event.inputTokens,
          event.outputTokens, event.totalTokens, event.estimated ? 1 : 0, event.costUsd,
          event.latencyMs, event.imageCount, event.retries || 0, event.prompt || '', event.ok],
      });
    },
    async recordImages(event) {
      if (!event.images?.length) return;
      const c = await db();
      await c.batch(event.images.map((image) => ({
        sql: 'INSERT INTO usage_images (ts, user_id, image) VALUES (?, ?, ?)',
        args: [event.ts, event.userId, image],
      })), 'write');
    },
    async loadUserDetail(userId, sinceMs = 0) {
      const c = await db();
      const [promptsRs, imagesRs] = await Promise.all([
        c.execute({
          sql: `SELECT ts, provider, model, total_tokens, retries, prompt, ok
            FROM usage_events WHERE user_id = ? AND ts >= ? AND prompt <> ''
            ORDER BY ts DESC LIMIT 100`,
          args: [userId, sinceMs],
        }),
        c.execute({
          sql: `SELECT ts, image FROM usage_images
            WHERE user_id = ? AND ts >= ? ORDER BY ts DESC LIMIT 60`,
          args: [userId, sinceMs],
        }).catch(() => ({ rows: [] })),
      ]);
      return {
        prompts: promptsRs.rows.map((r) => ({
          ts: Number(r.ts), userId, provider: String(r.provider), model: String(r.model),
          totalTokens: Number(r.total_tokens), retries: Number(r.retries || 0),
          prompt: String(r.prompt || ''), ok: Number(r.ok),
        })),
        images: imagesRs.rows.map((r) => ({ ts: Number(r.ts), userId, image: String(r.image) })),
      };
    },
    async loadUsage(sinceMs = 0) {
      const c = await db();
      const rs = await c.execute({
        sql: `SELECT ts, user_id, provider, model, input_tokens, output_tokens,
          total_tokens, estimated, cost_usd, latency_ms, image_count, retries, prompt, ok
          FROM usage_events WHERE ts >= ? ORDER BY ts`,
        args: [sinceMs],
      });
      return rs.rows.map(r => ({
        ts: Number(r.ts), userId: String(r.user_id), provider: String(r.provider),
        model: String(r.model), inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens), totalTokens: Number(r.total_tokens),
        estimated: !!Number(r.estimated),
        costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
        latencyMs: Number(r.latency_ms), imageCount: Number(r.image_count),
        retries: Number(r.retries || 0), prompt: String(r.prompt || ''),
        ok: Number(r.ok),
      }));
    },
    withLock(update) {
      const run = chain.then(() => update(), () => update());
      chain = run.then(() => {}, () => {});
      return run;
    },
  };
}

export function createStorage(env = process.env) {
  return String(env.TURSO_DATABASE_URL || '').trim() ? tursoStorage(env) : fileStorage(env);
}
