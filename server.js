// dhanda backend — API keys + user accounts SIRF yahan rehte hain, PC par kabhi nahi.
// Run: AI keys env me set karke `node server.js`
// Users sirf admin banata hai: node scripts/users.js add <id>   (server par chalao)

import http from 'node:http';
import { buildProviders, listModels, chat } from './lib/providers.js';
import { loadUsers, saveUsers, loadSessions, saveSessions, createSession, validateSession, verifyPassword, hashPassword } from './lib/auth.js';

const PORT = process.env.PORT || 3000;
const USERS_FILE = process.env.DHANDA_USERS_FILE || './users.json';
const SESSIONS_FILE = process.env.DHANDA_SESSIONS_FILE || './sessions.json';
const providers = buildProviders();
const sessions = loadSessions(SESSIONS_FILE);

// Bootstrap user — sirf tab jab host par terminal/console na mile.
// Admin host ke env vars me ye do values set karta hai:
//   DHANDA_BOOTSTRAP_USER, DHANDA_BOOTSTRAP_PASSWORD
// Server start par: user na ho to hash karke bana do, ho to kuch mat karo.
// Password kabhi code/repo/log me nahi aata — sirf host ke env me rehta hai.
// Env vars hatane mat — redeploy par users.json wipe ho to yehi user dobara banayega.
const bootstrapUser = String(process.env.DHANDA_BOOTSTRAP_USER || '').trim();
const bootstrapPass = process.env.DHANDA_BOOTSTRAP_PASSWORD || '';
if (bootstrapUser && bootstrapPass) {
  try {
    const users = loadUsers(USERS_FILE);
    if (!users[bootstrapUser]) {
      users[bootstrapUser] = hashPassword(bootstrapPass);
      saveUsers(USERS_FILE, users);
      console.log(`bootstrap user ban gaya: ${bootstrapUser}`);
    }
  } catch (e) {
    // Write fail (jaise SnapDeploy par /app read-only ho) to server crash
    // na ho — saaf reason log karo, taaki admin sahi path set kar sake.
    console.log(`bootstrap user nahi ban paya: ${e.message} — DHANDA_USERS_FILE ko writable path (jaise /tmp/users.json) par set karo`);
  }
}

console.log('Providers:', providers.map(p => `${p.id} (${p.keys.length} keys, ${p.models.length} models)`).join(' | ') || 'koi nahi');
console.log('Users:', Object.keys(loadUsers(USERS_FILE)).join(', ') || '(koi nahi — pehle node scripts/users.js add <id> chalao)');

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Rate limits: chat har user ke liye 120/min, login har IP ke liye 10/min (brute force rokne ke liye).
function makeLimiter(limit) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const rec = hits.get(key) || { count: 0, start: now };
    if (now - rec.start > 60000) { rec.count = 0; rec.start = now; }
    rec.count++;
    hits.set(key, rec);
    return rec.count <= limit;
  };
}
const chatRateOk = makeLimiter(120);
const loginRateOk = makeLimiter(10);

function authed(req) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m) return null;
  return validateSession(sessions, m[1]);
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

const server = http.createServer(async (req, res) => {
  try {
    const ip = req.socket.remoteAddress || 'unknown';

    if (req.method === 'GET' && req.url === '/') {
      return send(res, 200, { ok: true, service: 'dhanda-backend' });
    }

    // Login — users file har baar fresh padhi jati hai, taaki admin ka naya user bina restart ke chale.
    if (req.method === 'POST' && req.url === '/login') {
      if (!loginRateOk(ip)) return send(res, 429, { error: 'bahut zyada login try — thoda ruk ke try karo' });
      const { id, password } = JSON.parse(await readBody(req) || '{}');
      const users = loadUsers(USERS_FILE);
      if (!Object.keys(users).length) return send(res, 503, { error: 'koi user configure nahi hai — admin se contact karo' });
      const stored = users[id];
      if (!stored || !verifyPassword(password, stored)) {
        return send(res, 401, { error: 'galat id ya password' });
      }
      const token = createSession(sessions, id);
      saveSessions(SESSIONS_FILE, sessions);
      console.log(`login: ${id}`);
      return send(res, 200, { token, userId: id });
    }

    // Session check (CLI startup par use hota hai).
    if (req.method === 'GET' && req.url === '/me') {
      const userId = authed(req);
      if (!userId) return send(res, 401, { error: 'unauthorized' });
      return send(res, 200, { userId });
    }

    // Neeche ke routes sirf logged-in users ke liye hain.
    const userId = authed(req);
    if (!userId) return send(res, 401, { error: 'unauthorized — pehle login karo' });

    if (req.method === 'GET' && req.url === '/models') {
      return send(res, 200, { models: listModels(providers) });
    }

    if (req.method === 'POST' && req.url === '/chat') {
      if (!chatRateOk(userId)) return send(res, 429, { error: 'rate limit: thoda ruk ke try karo' });
      const body = await readBody(req);
      if (body.length > 2_000_000) return send(res, 413, { error: 'body too large' });
      const { messages, tools, model, provider } = JSON.parse(body || '{}');
      if (!Array.isArray(messages)) return send(res, 400, { error: 'messages array chahiye' });
      // Provider filter sirf auto mode par lagta hai — specific model ki
      // choice par filter ignore hota hai (specific kabhi silently switch nahi karta).
      const isAuto = !model || model === 'auto';
      if (provider && isAuto && !providers.some(p => p.id === provider)) {
        return send(res, 400, { error: `Provider "${provider}" configure nahi hai — uski KEYS Azure ke Environment variables me add karo, koi code change nahi chahiye. Configure hue providers: ${providers.map(p => p.id).join(', ') || 'koi nahi'}` });
      }
      const out = await chat(providers, model || 'auto', messages, tools, provider && isAuto ? provider : null);
      console.log(`served: ${userId} -> ${out.provider}/${out.model}`);
      return send(res, 200, out.message);
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.log('error:', e.message);
    return send(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log('dhanda backend chal raha hai, port ' + PORT));
