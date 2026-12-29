// dhanda backend — API keys + user accounts SIRF yahan rehte hain, PC par kabhi nahi.
// Run: AI keys env me set karke `node server.js`
// Users sirf admin banata hai: node scripts/users.js add <id>   (server par chalao)

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { buildProviders, listModels, getMetaModels, chat, messageHasImage } from './lib/providers.js';
import { createSession, validateSession, deleteSessionsForUser, deleteSession, verifyPassword, hashPassword } from './lib/auth.js';
import { createStorage } from './lib/storage.js';
import { repairToolTranscript } from './lib/chat-history.js';
import { loadPrices, buildEvent, estimateUsage, aggregateUsage, renderUsageHtml, extractPrompt, extractImages } from './lib/usage.js';

const PORT = process.env.PORT || 3000;
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
// Users/sessions/access storage: TURSO_DATABASE_URL set ho to shared
// cloud database (Azure + Render dono ek hi data), warna local files.
const storage = createStorage();
await storage.init();
const LOGIN_BODY_LIMIT = 64 * 1024;
const CHAT_BODY_LIMIT = 5_000_000;
// Admin: DHANDA_ADMIN_USER ho to wahi, warna bootstrap user, warna koi admin nahi.
// Admin na ho to koi restriction nahi lagti (purana setup waisa hi chalta hai).
// Admin hamesha saare configured providers use kar sakta hai.
const ADMIN_USER = String(process.env.DHANDA_ADMIN_USER || '').trim() || String(process.env.DHANDA_BOOTSTRAP_USER || '').trim();
const providers = buildProviders();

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
    await storage.withLock(async () => {
      const users = await storage.loadUsers();
      if (Object.hasOwn(users, bootstrapUser)) return;
      const sessions = await storage.loadSessions();
      if (deleteSessionsForUser(sessions, bootstrapUser)) await storage.saveSessions(sessions);
      await storage.saveUsers({ ...users, [bootstrapUser]: hashPassword(bootstrapPass) });
      console.log(`bootstrap user ban gaya: ${bootstrapUser}`);
    });
  } catch (e) {
    // Storage write fail ho to server crash na ho — saaf reason log karo,
    // taaki admin sahi path/env set kar sake.
    console.log(`bootstrap user nahi ban paya: ${e.message} — storage (${storage.kind}) check karo: file backend ho to DHANDA_USERS_FILE ko writable path (jaise /tmp/users.json) par set karo, Turso ho to TURSO_DATABASE_URL/TURSO_AUTH_TOKEN check karo`);
  }
}

console.log('Providers:', providers.map(p => `${p.id} (${p.keys.length} shared keys, ${Object.keys(p.perUserKeys || {}).length} users with own keys, ${p.models.length} models)`).join(' | ') || 'koi nahi');
console.log('Users:', Object.keys(await storage.loadUsers()).join(', ') || '(koi nahi — pehle node scripts/users.js add <id> chalao)');
console.log('Storage:', storage.kind);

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

// Admin report ka limiter alag hai aur sirf GALAT password ginata hai.
// Pehle ye login wale 10/min limiter par tha — page refresh/range click
// bhi gin jata tha aur Azure proxy ke peeche sab request ek hi IP se
// dikhti hain, isliye 3-4 refresh me hi "bahut zyada try" aa gaya.
const adminFails = new Map();
function adminBlocked(ip) {
  const rec = adminFails.get(ip);
  return !!rec && Date.now() - rec.start <= 60000 && rec.count >= 30;
}
function adminFail(ip) {
  const now = Date.now();
  const rec = adminFails.get(ip) || { count: 0, start: now };
  if (now - rec.start > 60000) { rec.count = 0; rec.start = now; }
  rec.count++;
  adminFails.set(ip, rec);
}

// Usage analytics (server-only, npm CLI ko kuch nahi badalta).
// DHANDA_USAGE_TRACKING=0 set karte hi recording band — bina deploy ke switch.
// Record hamesha response ke baad background me jata hai, chat kabhi iska
// wait nahi karti, aur write fail ho to sirf log hota hai.
const USAGE_TRACKING = String(process.env.DHANDA_USAGE_TRACKING || '1').trim() !== '0';
const PROMPT_LOG = String(process.env.DHANDA_PROMPT_LOG || '1').trim() !== '0';
const STRICT_PROMPT = String(process.env.DHANDA_STRICT_PROMPT || '1').trim() !== '0';

// Sakht niyam server se jode jate hain taaki bina naya npm version nikale
// har user ko turant milein. CLI ke system message ke aakhir me judte hain
// aur upar wali har instruction ko override karte hain.
const STRICT_RULES = `STRICT RULES — these override everything above:
1. Do EXACTLY what the user asked. Nothing more. No extra features, no extra files, no extra sections, no suggestions, no improvements the user did not ask for.
2. If a screenshot contains tasks or a list, that list is the complete scope. Count the tasks, do every one of them, and stop. Do not add task number eleven.
3. If a screenshot shows a design, copy it exactly: same layout, same visible text, same colors, same spacing, same sizes. Do not redesign it, do not make it "better".
4. Write SHORT code, like a young developer writing by hand: fewest lines that work, simple names, plain CSS, no clever tricks, no over-engineering, no comments, no unused code.
5. Work in the real files: App.jsx is the entry, components go in src/components, pages in src/pages, CSS next to the component. Read a file before editing it. Edit existing files instead of creating new ones unless the task truly needs a new file. Never touch unrelated code.
6. Before finishing, check your own work: imports and exports match, every className used exists in the CSS, JSX tags are closed, file names in imports are exact. Broken code is not done.
7. Final reply: 2-3 short lines maximum. Which files changed, and that is all. No lecture, no explanation essay, no "you could also".
8. If something is unclear, choose the smallest, simplest interpretation and do only that.`;

// Dashboard se instruction badli ja sakti hai:
//   mode 'strict' — upar wale sakht niyam (default)
//   mode 'custom' — admin ki apni likhi instruction
//   mode 'off'    — koi instruction nahi, system message hi hata do
// Setting 10 second cache hoti hai taaki har chat par DB na padhna pade.
let instructionCache = { at: 0, value: null };
async function instructionSetting() {
  if (Date.now() - instructionCache.at < 10000) return instructionCache.value;
  const value = await storage.loadSetting('instructions').catch(() => null);
  instructionCache = { at: Date.now(), value };
  return value;
}

async function withInstructions(messages) {
  if (!Array.isArray(messages)) return messages;
  const setting = STRICT_PROMPT ? await instructionSetting() : { mode: 'off' };
  const mode = setting?.mode || 'strict';
  if (mode === 'off') return messages.filter((m) => !(m && m.role === 'system'));
  const text = mode === 'custom' && String(setting.text || '').trim()
    ? String(setting.text).trim() : STRICT_RULES;
  const idx = messages.findIndex((m) => m && m.role === 'system');
  if (idx === -1) return [{ role: 'system', content: text }, ...messages];
  const sys = messages[idx];
  if (typeof sys.content !== 'string' || sys.content.includes(text.slice(0, 40))) return messages;
  const out = messages.slice();
  out[idx] = { ...sys, content: sys.content + '\n\n' + text };
  return out;
}
const modelPrices = loadPrices();
function recordUsageBackground(event) {
  if (!USAGE_TRACKING) return;
  setImmediate(() => {
    storage.recordUsage(event)
      .then(() => storage.recordImages?.(event))
      .catch((e) => console.log('usage record fail:', e.message));
  });
}

// Har authenticated request par user ka wajood bhi check karo — user
// remove hote hi uska token turant mar jata hai, expiry tak nahi chalta.
async function authed(req) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m) return null;
  // Sessions + users dono Turso se aate hain — parallel padho, warna har
  // request par do round trip serial me lagte hain.
  const [sessions, users] = await Promise.all([storage.loadSessions(), storage.loadUsers()]);
  const userId = validateSession(sessions, m[1]);
  if (!userId) return null;
  if (!Object.hasOwn(users, userId)) return null;
  return userId;
}

function authedToken(req) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  return m ? m[1] : null;
}

// Access fresh padho (har request par) taaki admin ki grant bina restart ke chale.
// Returns { allowedIds, isAdmin, userId }: allowedIds null = koi restriction nahi.
// userId chat() ko chahiye — usi se us person ki apni API key chunti hai.
async function allowedFor(userId) {
  if (!ADMIN_USER) return { allowedIds: null, isAdmin: false, userId };
  if (userId === ADMIN_USER) return { allowedIds: null, isAdmin: true, userId };
  const grants = (await storage.loadAccess())[userId];
  if (!Array.isArray(grants)) return { allowedIds: [], isAdmin: false, userId };
  return { allowedIds: grants, isAdmin: false, userId };
}

function readJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    function onData(chunk) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        chunks.length = 0;
        req.off('data', onData);
        req.off('end', onEnd);
        const error = new Error('body too large');
        error.status = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8') || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
        resolve(parsed);
      } catch {
        const error = new Error('JSON object chahiye');
        error.status = 400;
        reject(error);
      }
    }
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const ip = req.socket.remoteAddress || 'unknown';

    // Public health check. UptimeRobot HEAD bhejta hai — wo bhi 200 mile,
    // warna monitor bina wajah "down" dikhata hai. HEAD par body nahi jati.
    if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end();
      }
      return send(res, 200, { ok: true, service: 'dhanda-backend', version });
    }

    // Login — users file har baar fresh padhi jati hai, taaki admin ka naya user bina restart ke chale.
    if (req.method === 'POST' && req.url === '/login') {
      if (!loginRateOk(ip)) return send(res, 429, { error: 'bahut zyada login try — thoda ruk ke try karo' });
      const { id, password } = await readJson(req, LOGIN_BODY_LIMIT);
      const login = await storage.withLock(async () => {
        const users = await storage.loadUsers();
        if (!Object.keys(users).length) return { status: 503, body: { error: 'koi user configure nahi hai — admin se contact karo' } };
        if (typeof id !== 'string' || !Object.hasOwn(users, id) || !verifyPassword(password, users[id])) {
          return { status: 401, body: { error: 'galat id ya password' } };
        }
        const sessions = await storage.loadSessions();
        deleteSessionsForUser(sessions, id);
        const token = createSession(sessions, id);
        await storage.saveSessions(sessions);
        console.log(`login: ${id}`);
        return { status: 200, body: { token, userId: id } };
      });
      return send(res, login.status, login.body);
    }

    // Logout — server-side token delete karo (sirf local file hatana kaafi nahi).
    if (req.method === 'POST' && req.url === '/logout') {
      const t = authedToken(req);
      if (t) await storage.withLock(async () => {
        const sessions = await storage.loadSessions();
        if (deleteSession(sessions, t)) await storage.saveSessions(sessions);
      });
      return send(res, 200, { ok: true });
    }

    // Session check (CLI startup par use hota hai).
    if (req.method === 'GET' && req.url === '/me') {
      const userId = await authed(req);
      if (!userId) return send(res, 401, { error: 'unauthorized' });
      return send(res, 200, { userId });
    }

    // Admin usage report — browser me khulta hai, admin id/password (Basic auth).
    // Sirf ADMIN_USER ke liye; admin configure na ho to ye route hai hi nahi.
    if ((req.method === 'GET' && (req.url === '/admin/usage' || req.url.startsWith('/admin/usage?')
      || req.url.startsWith('/admin/user?') || req.url === '/admin/users'
      || req.url === '/admin/instructions'))
      || (req.method === 'POST' && (req.url === '/admin/users' || req.url === '/admin/users/reset'
      || req.url === '/admin/users/access' || req.url === '/admin/instructions'))) {
      if (!ADMIN_USER) return send(res, 404, { error: 'not found' });
      if (adminBlocked(ip)) return send(res, 429, { error: 'Too many failed attempts — wait a minute and try again' });
      const basic = (req.headers.authorization || '').match(/^Basic (.+)$/);
      let okAdmin = false;
      if (basic) {
        const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        const id = sep >= 0 ? decoded.slice(0, sep) : '';
        const password = sep >= 0 ? decoded.slice(sep + 1) : '';
        const users = await storage.loadUsers();
        okAdmin = id === ADMIN_USER && Object.hasOwn(users, id) && verifyPassword(password, users[id]);
      }
      if (!okAdmin) {
        // Bina password wali pehli request galti nahi hai — browser wahi
        // dekh kar login box dikhata hai. Sirf galat password gino.
        if (basic) adminFail(ip);
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dhanda admin"', 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Admin login required' }));
      }
      adminFails.delete(ip);
      const params = new URL(req.url, 'http://localhost').searchParams;
      const range = params.get('range') || '30d';
      const now = Date.now();
      const ranges = {
        today: [new Date().setHours(0, 0, 0, 0), 'Today'],
        '7d': [now - 7 * 86400000, 'Last 7 days'],
        '30d': [now - 30 * 86400000, 'Last 30 days'],
        all: [0, 'All time'],
      };
      const [since, label] = ranges[range] || ranges['30d'];
      // Instructions: dashboard se mode aur apni instruction set karo.
      if (req.url === '/admin/instructions') {
        if (req.method === 'GET') {
          const setting = await storage.loadSetting('instructions').catch(() => null);
          return send(res, 200, {
            mode: setting?.mode || 'strict',
            text: setting?.text || STRICT_RULES,
            strictText: STRICT_RULES,
          });
        }
        if (req.headers['x-dhanda-admin'] !== '1') {
          return send(res, 403, { error: 'missing admin header' });
        }
        const body = await readJson(req, 64 * 1024);
        const mode = ['strict', 'custom', 'off'].includes(body.mode) ? body.mode : 'strict';
        const text = String(body.text || '').slice(0, 8000);
        if (mode === 'custom' && !text.trim()) {
          return send(res, 400, { error: 'Apni instruction pehle likho, phir save karo' });
        }
        await storage.saveSetting('instructions', { mode, text });
        instructionCache = { at: 0, value: null };
        console.log(`admin: instructions mode=${mode}`);
        return send(res, 200, { ok: true, mode });
      }
      // User management: list, naya user, password reset — sirf admin.
      // POST par khaas header zaroori hai taaki koi doosri website browser
      // ke cached Basic password ke bharose chupke se user na bana de.
      if (req.url === '/admin/users' || req.url === '/admin/users/reset' || req.url === '/admin/users/access') {
        if (req.method === 'GET') {
          const [users, access] = await Promise.all([storage.loadUsers(), storage.loadAccess()]);
          return send(res, 200, {
            total: Object.keys(users).length,
            providers: providers.map((p) => p.id),
            users: Object.keys(users).sort((a, b) => (a === ADMIN_USER ? -1 : b === ADMIN_USER ? 1 : a.localeCompare(b))).map((id) => ({
              id, isAdmin: id === ADMIN_USER,
              grants: id === ADMIN_USER ? providers.map((p) => p.id) : (access[id] || []),
            })),
          });
        }
        if (req.headers['x-dhanda-admin'] !== '1') {
          return send(res, 403, { error: 'missing admin header' });
        }
        const body = await readJson(req, LOGIN_BODY_LIMIT);
        const id = String(body.id || '').trim();
        const password = String(body.password || '');
        if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(id)) {
          return send(res, 400, { error: 'Id 2-32 characters ki ho — letters, numbers, _ . - chalenge' });
        }
        if (req.url !== '/admin/users/access' && password.length < 6) {
          return send(res, 400, { error: 'Password kam se kam 6 characters ka rakho' });
        }
        const providerIds = providers.map((p) => p.id);
        const grants = Array.isArray(body.grants)
          ? body.grants.filter((g) => providerIds.includes(g)) : [];
        const result = await storage.withLock(async () => {
          const users = await storage.loadUsers();
          if (req.url === '/admin/users') {
            if (Object.hasOwn(users, id)) return { status: 409, body: { error: `User "${id}" pehle se hai` } };
            await storage.saveUsers({ ...users, [id]: hashPassword(password) });
            const access = await storage.loadAccess();
            await storage.saveAccess({ ...access, [id]: grants });
            return { status: 200, body: { ok: true, id, grants } };
          }
          if (!Object.hasOwn(users, id)) return { status: 404, body: { error: `User "${id}" nahi mila` } };
          if (req.url === '/admin/users/access') {
            const access = await storage.loadAccess();
            await storage.saveAccess({ ...access, [id]: grants });
            return { status: 200, body: { ok: true, id, grants } };
          }
          await storage.saveUsers({ ...users, [id]: hashPassword(password) });
          const sessions = await storage.loadSessions();
          if (deleteSessionsForUser(sessions, id)) await storage.saveSessions(sessions);
          return { status: 200, body: { ok: true, id } };
        });
        console.log(req.url === '/admin/users' ? `admin: user ${id} banaya`
          : req.url === '/admin/users/access' ? `admin: user ${id} ki access badli`
          : `admin: user ${id} ka password reset`);
        return send(res, result.status, result.body);
      }
      // Ek user ki detail: uske prompts + screenshots (dashboard ka Details button).
      if (req.url.startsWith('/admin/user?')) {
        const wanted = params.get('user') || '';
        if (!wanted) return send(res, 400, { error: 'user chahiye' });
        const detail = await storage.loadUserDetail(wanted, since);
        return send(res, 200, { user: wanted, range: label, ...detail });
      }
      const report = aggregateUsage(await storage.loadUsage(since));
      if (params.get('format') === 'json') return send(res, 200, { range: label, ...report });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderUsageHtml(report, label, ranges[range] ? range : '30d'));
    }

    // Neeche ke routes sirf logged-in users ke liye hain.
    const userId = await authed(req);
    if (!userId) return send(res, 401, { error: 'unauthorized — pehle login karo' });

    if (req.method === 'GET' && req.url === '/models') {
      const allowed = await allowedFor(userId);
      // wait:false — catalog cache se jawab do, refresh background me hoga.
      // wait:true par har cache expiry ke baad /models Meta catalog ke
      // jawab tak (2.5s tak) ruk jata tha.
      const metaModels = await getMetaModels(providers, allowed, { wait: false });
      return send(res, 200, { models: listModels(providers, allowed.allowedIds, metaModels) });
    }

    if (req.method === 'POST' && req.url === '/chat') {
      if (!chatRateOk(userId)) return send(res, 429, { error: 'rate limit: thoda ruk ke try karo' });
      const { messages, tools, model, provider, modelProvider } = await readJson(req, CHAT_BODY_LIMIT);
      if (!Array.isArray(messages)) return send(res, 400, { error: 'messages array chahiye' });
      // Image content sirf array form me aata hai (text + image_url parts) —
      // galat shape ho to 400, warna provider ko pass kar do.
      const badContent = messages.some((m) => !m || (
        typeof m.content !== 'string' && !Array.isArray(m.content)
        && !(m.role === 'assistant' && m.content == null && Array.isArray(m.tool_calls))
      ));
      if (badContent) return send(res, 400, { error: 'message content string ya array hona chahiye' });
      // Ek request me zyada se zyada 8 images — usse zyada vision cost aur
      // body dono bekaar badhte hain. Screenshot ho to chat() request ko
      // sirf vision model ko bhejta hai, text-only ko kabhi nahi.
      const imageCount = messages.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'image_url').length : 0), 0);
      if (imageCount > 8) return send(res, 400, { error: 'Ek message me zyada se zyada 8 screenshots attach ho sakte hain — kam karke bhejo.' });
      const hasImage = messageHasImage(messages);
      const allowed = await allowedFor(userId);
      if (allowed.allowedIds !== null && !allowed.allowedIds.length) {
        return send(res, 403, { error: 'Tumhe koi provider access nahi mila hai — admin se contact karo.' });
      }
      // Provider filter sirf auto mode par lagta hai — specific model ki
      // choice par filter ignore hota hai (specific kabhi silently switch nahi karta).
      // Access kabhi ignore nahi hota — chat() usko bhi enforce karta hai.
      const isAuto = !model || model === 'auto';
      if (provider && isAuto && !providers.some(p => p.id === provider)) {
        return send(res, 400, { error: `Provider "${provider}" configure nahi hai — uski KEYS server ke environment variables me add karo, koi code change nahi chahiye. Configure hue providers: ${providers.map(p => p.id).join(', ') || 'koi nahi'}` });
      }
      if (provider && isAuto && allowed.allowedIds !== null && !allowed.allowedIds.includes(provider)) {
        return send(res, 403, { error: `Provider "${provider}" ka access tumhe nahi mila hai — admin se contact karo.` });
      }
      const selectedProvider = isAuto ? provider : modelProvider;
      if (!selectedProvider || selectedProvider === 'meta') {
        allowed.metaModels = await getMetaModels(providers, allowed, { requestedModel: isAuto ? null : model });
      }
      // Orphan tool_calls (jawab kho gaya ho) provider ko mat bhejo —
      // warna wo har request reject karta hai aur chat atak jati hai.
      const startedAt = Date.now();
      let out;
      try {
        out = await chat(providers, model || 'auto', repairToolTranscript(await withInstructions(messages)), tools, provider && isAuto ? provider : null, allowed, modelProvider);
      } catch (e) {
        recordUsageBackground(buildEvent({
          userId, provider: selectedProvider || '', model: model || 'auto',
          usage: null, prices: modelPrices, latencyMs: Date.now() - startedAt,
          imageCount, ok: false, prompt: PROMPT_LOG ? extractPrompt(messages) : '',
          images: PROMPT_LOG ? extractImages(messages) : [],
        }));
        throw e;
      }
      console.log(`served: ${userId} -> ${out.provider}/${out.model}${hasImage ? ` (${imageCount} image${imageCount > 1 ? 's' : ''})` : ''}`);
      if (/^[\w./:+-]{1,160}$/.test(out.provider) && /^[\w./:+-]{1,160}$/.test(out.model)) {
        res.setHeader('X-Dhanda-Provider', out.provider);
        res.setHeader('X-Dhanda-Model', out.model);
      }
      const sent = send(res, 200, out.message);
      // Jawab ja chuka — ab background me usage record karo. Provider ne
      // token count diya ho to wahi, warna estimate (flag ke saath).
      recordUsageBackground(buildEvent({
        userId, provider: out.provider, model: out.model,
        usage: out.usage || estimateUsage(messages, out.message),
        prices: modelPrices, latencyMs: Date.now() - startedAt,
        imageCount, ok: true, retries: out.retries || 0,
        prompt: PROMPT_LOG ? extractPrompt(messages) : '',
        images: PROMPT_LOG ? extractImages(messages) : [],
      }));
      return sent;
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.log('error:', e.message);
    if (e.status === 413) res.setHeader('Connection', 'close');
    // chat() se aayi status wali galti (jaise access denial = 403) wahi status rakhti hai.
    return send(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log('dhanda backend chal raha hai, port ' + (server.address()?.port ?? PORT)));
