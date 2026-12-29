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

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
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
  const settingsFile = env.DHANDA_SETTINGS_FILE || './settings.json';
  return {
    kind: 'file',
    async init() {},
    async loadUsers() { return loadUsersFile(usersFile); },
    async saveUsers(users) { saveUsersFile(usersFile, users); },
    async loadSessions() { return loadSessionsFile(sessionsFile); },
    async saveSessions(sessions) { saveSessionsFile(sessionsFile, sessions); },
    async loadAccess() { return loadAccessFile(accessFile); },
    async loadSetting(key) {
      try { return JSON.parse(readFileSync(settingsFile, 'utf8'))[key] ?? null; }
      catch { return null; }
    },
    async saveSetting(key, value) {
      let all = {};
      try { all = JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { /* nayi file */ }
      all[key] = value;
      writeFileSync(settingsFile, JSON.stringify(all, null, 2));
    },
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

  // Database down ho to kaam rukna nahi chahiye: users/sessions/access ki
  // aakhri sahi copy memory me rakho. DB jawab na de to usi copy se login
  // aur chat chalta rahe; us dauraan hue badlav (naya session waghera)
  // pending me rakh kar DB wapas aate hi likh do.
  const cache = { users: null, sessions: null, access: null };
  const settingCache = {};
  const pending = { users: null, sessions: null, access: null };
  const pendingUsage = [];
  let dbDownLogged = false;
  const clone = (v) => JSON.parse(JSON.stringify(v));

  function noteDbDown(e) {
    if (!dbDownLogged) {
      console.log('database jawab nahi de raha — memory wali copy se kaam chal raha hai:', e.message);
      dbDownLogged = true;
    }
  }

  async function flushPending() {
    for (const key of ['users', 'sessions', 'access']) {
      if (!pending[key]) continue;
      const value = pending[key];
      try {
        await savers[key](value);
        if (pending[key] === value) pending[key] = null;
      } catch { return; } // abhi bhi down hai, agli baar phir try hoga
    }
    while (pendingUsage.length) {
      const event = pendingUsage[0];
      try {
        if (!event.usageWritten) await insertUsage(event);
        if (event.images?.length) await insertImages(event);
        pendingUsage.shift();
      } catch { return; }
    }
    if (dbDownLogged) {
      console.log('database wapas aa gaya — pending badlav likh diye gaye.');
      dbDownLogged = false;
    }
  }

  const savers = {
    users: (users) => replaceAll(['DELETE FROM users',
      ...Object.entries(users).map(([id, hash]) => ({
        sql: 'INSERT INTO users (id, hash) VALUES (?, ?)', args: [id, String(hash)] }))]),
    sessions: (sessions) => replaceAll(['DELETE FROM sessions',
      ...Object.entries(sessions)
        .filter(([, v]) => v && v.userId && v.expiresAt)
        .map(([token, v]) => ({
          sql: 'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
          args: [token, String(v.userId), Number(v.expiresAt)] }))]),
    access: (access) => replaceAll(['DELETE FROM access',
      ...Object.entries(access)
        .filter(([, grants]) => Array.isArray(grants))
        .map(([id, grants]) => ({
          sql: 'INSERT INTO access (user_id, grants) VALUES (?, ?)',
          args: [id, JSON.stringify(grants)] }))]),
  };

  async function insertUsage(event) {
    const c = await db();
    await c.execute({
      sql: `INSERT INTO usage_events (ts, user_id, provider, model, input_tokens,
        output_tokens, total_tokens, estimated, cost_usd, latency_ms, image_count, retries, prompt, ok)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [event.ts, event.userId, event.provider, event.model, event.inputTokens,
        event.outputTokens, event.totalTokens, event.estimated ? 1 : 0, event.costUsd,
        event.latencyMs, event.imageCount, event.retries || 0, event.prompt || '', event.ok],
    });
  }

  async function insertImages(event) {
    const c = await db();
    await c.batch(event.images.map((image) => ({
      sql: 'INSERT INTO usage_images (ts, user_id, image) VALUES (?, ?, ?)',
      args: [event.ts, event.userId, image],
    })), 'write');
  }

  async function loadWithCache(key, loader) {
    try {
      const value = await loader();
      // Pending badlav DB wali copy se naye hain — unhe cache me rakho,
      // pehle flush try karo, phir jo sach hai wahi do.
      if (pending[key]) {
        await flushPending();
        if (pending[key]) return clone(pending[key]);
        return clone(cache[key] ?? value);
      }
      cache[key] = clone(value);
      flushPending().catch(() => {});
      return value;
    } catch (e) {
      if (cache[key] || pending[key]) {
        noteDbDown(e);
        return clone(pending[key] ?? cache[key]);
      }
      throw e;
    }
  }

  async function saveWithCache(key, value, saver) {
    cache[key] = clone(value);
    try {
      await saver(value);
      if (pending[key]) { pending[key] = null; }
      flushPending().catch(() => {});
    } catch (e) {
      noteDbDown(e);
      pending[key] = clone(value);
    }
  }

  return {
    kind: 'turso',
    async init() {
      let c;
      try {
        c = await db();
        await c.batch([
        'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, hash TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)',
        'CREATE TABLE IF NOT EXISTS access (user_id TEXT PRIMARY KEY, grants TEXT NOT NULL)',
          'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
        ], 'write');
      } catch (e) {
        // Start par hi DB down ho to server phir bhi khada rahe — cache
        // khaali hoga isliye login tab tak nahi hoga jab tak DB na aaye,
        // par process zinda rahega aur DB aate hi sab chal padega.
        console.log('database start par nahi mila, server phir bhi chal raha hai:', e.message);
        return;
      }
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
      return loadWithCache('users', async () => {
        const c = await db();
        const rs = await c.execute('SELECT id, hash FROM users');
        return Object.fromEntries(rs.rows.map(r => [String(r.id), String(r.hash)]));
      });
    },
    async saveUsers(users) {
      await saveWithCache('users', users, savers.users);
    },
    async loadSessions() {
      return loadWithCache('sessions', async () => {
        const c = await db();
        const now = Date.now();
        await c.execute({ sql: 'DELETE FROM sessions WHERE expires_at < ?', args: [now] });
        const rs = await c.execute('SELECT token, user_id, expires_at FROM sessions');
        return Object.fromEntries(rs.rows.map(r => [String(r.token), { userId: String(r.user_id), expiresAt: Number(r.expires_at) }]));
      });
    },
    async saveSessions(sessions) {
      await saveWithCache('sessions', sessions, savers.sessions);
    },
    async loadSetting(key) {
      try {
        const c = await db();
        await c.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        const rs = await c.execute({ sql: 'SELECT value FROM settings WHERE key = ?', args: [key] });
        const value = rs.rows.length ? JSON.parse(String(rs.rows[0].value)) : null;
        settingCache[key] = value;
        return value;
      } catch (e) {
        if (key in settingCache) { noteDbDown(e); return settingCache[key]; }
        return null;
      }
    },
    async saveSetting(key, value) {
      settingCache[key] = value;
      const c = await db();
      await c.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      await c.execute({
        sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        args: [key, JSON.stringify(value)],
      });
    },
    async loadAccess() {
      return loadWithCache('access', async () => {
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
      });
    },
    async saveAccess(access) {
      await saveWithCache('access', access, savers.access);
    },
    async recordUsage(event) {
      try {
        await insertUsage(event);
        flushPending().catch(() => {});
      } catch (e) {
        noteDbDown(e);
        if (pendingUsage.length < 500) pendingUsage.push(event);
      }
    },
    async recordImages(event) {
      if (!event.images?.length) return;
      // Event pehle hi pending queue me gaya ho to uske screenshots bhi
      // usi ke saath flush honge, dobara mat bhejo.
      if (pendingUsage.includes(event)) return;
      try {
        await insertImages(event);
      } catch (e) {
        noteDbDown(e);
        if (pendingUsage.length < 500) pendingUsage.push({ ...event, usageWritten: true });
      }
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
