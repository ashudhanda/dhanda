// dhanda backend — API keys + user accounts SIRF yahan rehte hain, PC par kabhi nahi.
// Run: AI keys env me set karke `node server.js`
// Users sirf admin banata hai: node scripts/users.js add <id>   (server par chalao)

import http from 'node:http';
import { buildProviders, listModels, chat, messageHasImage } from './lib/providers.js';
import { loadUsers, saveUsers, loadSessions, saveSessions, createSession, validateSession, deleteSessionsForUser, deleteSession, loadAccess, verifyPassword, hashPassword } from './lib/auth.js';

const PORT = process.env.PORT || 3000;
const USERS_FILE = process.env.DHANDA_USERS_FILE || './users.json';
const SESSIONS_FILE = process.env.DHANDA_SESSIONS_FILE || './sessions.json';
const ACCESS_FILE = process.env.DHANDA_ACCESS_FILE || './user-access.json';
// Admin: DHANDA_ADMIN_USER ho to wahi, warna bootstrap user, warna koi admin nahi.
// Admin na ho to koi restriction nahi lagti (purana setup waisa hi chalta hai).
// Admin hamesha saare configured providers use kar sakta hai.
const ADMIN_USER = String(process.env.DHANDA_ADMIN_USER || '').trim() || String(process.env.DHANDA_BOOTSTRAP_USER || '').trim();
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

console.log('Providers:', providers.map(p => `${p.id} (${p.keys.length} shared keys, ${Object.keys(p.perUserKeys || {}).length} users with own keys, ${p.models.length} models)`).join(' | ') || 'koi nahi');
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

// Har authenticated request par user ka wajood bhi check karo — user
// remove hote hi uska token turant mar jata hai, expiry tak nahi chalta.
function authed(req) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m) return null;
  const userId = validateSession(sessions, m[1]);
  if (!userId) return null;
  if (!loadUsers(USERS_FILE)[userId]) return null;
  return userId;
}

function authedToken(req) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  return m ? m[1] : null;
}

// Access fresh padho (har request par) taaki admin ki grant bina restart ke chale.
// Returns { allowedIds, isAdmin, userId }: allowedIds null = koi restriction nahi.
// userId chat() ko chahiye — usi se us person ki apni API key chunti hai.
function allowedFor(userId) {
  if (!ADMIN_USER) return { allowedIds: null, isAdmin: false, userId };
  if (userId === ADMIN_USER) return { allowedIds: null, isAdmin: true, userId };
  const grants = loadAccess(ACCESS_FILE)[userId];
  if (!Array.isArray(grants)) return { allowedIds: [], isAdmin: false, userId };
  return { allowedIds: grants, isAdmin: false, userId };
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
      // Strict single session: isi user ke saare purane tokens hata do,
      // phir naya token banao. Purani jagah ka session turant 401 hoga.
      // (Block nahi karte — purana PC crash hua ho to asli user lockout na ho.)
      deleteSessionsForUser(sessions, id);
      const token = createSession(sessions, id);
      saveSessions(SESSIONS_FILE, sessions);
      console.log(`login: ${id}`);
      return send(res, 200, { token, userId: id });
    }

    // Logout — server-side token delete karo (sirf local file hatana kaafi nahi).
    if (req.method === 'POST' && req.url === '/logout') {
      const t = authedToken(req);
      if (t && deleteSession(sessions, t)) saveSessions(SESSIONS_FILE, sessions);
      return send(res, 200, { ok: true });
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
      const allowed = allowedFor(userId);
      return send(res, 200, { models: listModels(providers, allowed.allowedIds) });
    }

    if (req.method === 'POST' && req.url === '/chat') {
      if (!chatRateOk(userId)) return send(res, 429, { error: 'rate limit: thoda ruk ke try karo' });
      const body = await readBody(req);
      // 5,000,000 bytes — ek saath 4 (zyada se zyada 8) screenshot attach
      // ho sakein, isliye purani 2 MB limit badhai gayi hai. CLI image ko
      // pehle shrink karta hai, isliye aam taur par body isse chhoti rehti hai.
      if (body.length > 5_000_000) return send(res, 413, { error: 'body too large' });
      const { messages, tools, model, provider } = JSON.parse(body || '{}');
      if (!Array.isArray(messages)) return send(res, 400, { error: 'messages array chahiye' });
      // Image content sirf array form me aata hai (text + image_url parts) —
      // galat shape ho to 400, warna provider ko pass kar do.
      const badContent = messages.some((m) => m && typeof m.content !== 'string' && !Array.isArray(m.content));
      if (badContent) return send(res, 400, { error: 'message content string ya array hona chahiye' });
      // Ek request me zyada se zyada 8 images — usse zyada vision cost aur
      // body dono bekaar badhte hain. Screenshot ho to chat() request ko
      // sirf vision model ko bhejta hai, text-only ko kabhi nahi.
      const imageCount = messages.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'image_url').length : 0), 0);
      if (imageCount > 8) return send(res, 400, { error: 'Ek message me zyada se zyada 8 screenshots attach ho sakte hain — kam karke bhejo.' });
      const hasImage = messageHasImage(messages);
      const allowed = allowedFor(userId);
      if (allowed.allowedIds !== null && !allowed.allowedIds.length) {
        return send(res, 403, { error: 'Tumhe koi provider access nahi mila hai — admin se contact karo.' });
      }
      // Provider filter sirf auto mode par lagta hai — specific model ki
      // choice par filter ignore hota hai (specific kabhi silently switch nahi karta).
      // Access kabhi ignore nahi hota — chat() usko bhi enforce karta hai.
      const isAuto = !model || model === 'auto';
      if (provider && isAuto && !providers.some(p => p.id === provider)) {
        return send(res, 400, { error: `Provider "${provider}" configure nahi hai — uski KEYS Azure ke Environment variables me add karo, koi code change nahi chahiye. Configure hue providers: ${providers.map(p => p.id).join(', ') || 'koi nahi'}` });
      }
      if (provider && isAuto && allowed.allowedIds !== null && !allowed.allowedIds.includes(provider)) {
        return send(res, 403, { error: `Provider "${provider}" ka access tumhe nahi mila hai — admin se contact karo.` });
      }
      const out = await chat(providers, model || 'auto', messages, tools, provider && isAuto ? provider : null, allowed);
      console.log(`served: ${userId} -> ${out.provider}/${out.model}${hasImage ? ` (${imageCount} image${imageCount > 1 ? 's' : ''})` : ''}`);
      return send(res, 200, out.message);
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.log('error:', e.message);
    // chat() se aayi status wali galti (jaise access denial = 403) wahi status rakhti hai.
    return send(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log('dhanda backend chal raha hai, port ' + PORT));
