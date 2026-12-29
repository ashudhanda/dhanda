// Usage analytics — sirf server par chalta hai, CLI/npm package me nahi jata.
// Har chat request ka ek chhota record: user, provider, model, tokens,
// cost estimate, latency. Message ka content kabhi store nahi hota.
// Recording hamesha response ke BAAD background me hoti hai, isliye
// chat ki speed par iska koi asar nahi padta.

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

// Provider response ka usage field — zyadatar OpenAI-compatible providers
// { prompt_tokens, completion_tokens, total_tokens } dete hain, kuch
// { input_tokens, output_tokens } bhi. Dono shape sambhalo.
export function parseUsage(data) {
  const u = data && typeof data === 'object' ? data.usage : null;
  if (!u || typeof u !== 'object') return null;
  const input = num(u.prompt_tokens ?? u.input_tokens);
  const output = num(u.completion_tokens ?? u.output_tokens);
  let total = num(u.total_tokens);
  if (input === null && output === null && total === null) return null;
  if (total === null) total = (input || 0) + (output || 0);
  return { inputTokens: input || 0, outputTokens: output || 0, totalTokens: total, estimated: false };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join(' ');
  }
  return '';
}

// Provider usage na de to text length se rough estimate (~4 chars/token).
// estimated flag report me dikhta hai taaki number pakka na lage.
export function estimateUsage(messages, replyMessage) {
  const inChars = (Array.isArray(messages) ? messages : [])
    .reduce((n, m) => n + textOf(m?.content).length, 0);
  const outChars = textOf(replyMessage?.content).length
    + (replyMessage?.tool_calls?.length ? JSON.stringify(replyMessage.tool_calls).length : 0);
  const inputTokens = Math.ceil(inChars / 4);
  const outputTokens = Math.ceil(outChars / 4);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
}

// Price table: [input, output] dollar per 10 lakh (1M) tokens.
// Meta ki official pricing (Ashu ne 29 Dec 2026 ko list di) default me hai.
// Env se override/add kar sakte ho:
//   DHANDA_MODEL_PRICES='{"meta/muse-spark-1.3":[2,8]}'
// :free wale model $0. Jiski price nahi pata, uski cost null rehti hai —
// report me "bina price" dikhega, galat $0 nahi.
// Note: cached input ki sasti rate alag se nahi lagti, isliye cache hit
// wali request ki cost thodi zyada estimate ho sakti hai.
const DEFAULT_PRICES = {
  'meta/muse-wonder-1.0': [4.00, 20.00],
  'meta/muse-spark-1.3': [1.25, 4.25],
  'meta/muse-spark-1.2': [1.25, 4.25],
  'meta/muse-spark-1.1': [1.25, 4.25],
  'meta/muse-ember-1.1': [0.07, 0.35],
  'meta/muse-ember-1.0': [0.10, 0.50],
};

export function loadPrices(env = process.env) {
  const out = { ...DEFAULT_PRICES };
  try {
    const parsed = JSON.parse(env.DHANDA_MODEL_PRICES || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value) && value.length === 2
        && Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))) {
        out[key] = [Number(value[0]), Number(value[1])];
      }
    }
    return out;
  } catch {
    return out;
  }
}

export function costOf(prices, provider, model, inputTokens, outputTokens) {
  if (typeof model === 'string' && model.endsWith(':free')) return 0;
  const price = prices[`${provider}/${model}`] ?? prices[model];
  if (!price) return null;
  return (inputTokens * price[0] + outputTokens * price[1]) / 1_000_000;
}

export function buildEvent({ userId, provider, model, usage, prices, latencyMs, imageCount, ok }) {
  return {
    ts: Date.now(),
    userId: String(userId || ''),
    provider: String(provider || ''),
    model: String(model || ''),
    inputTokens: usage?.inputTokens || 0,
    outputTokens: usage?.outputTokens || 0,
    totalTokens: usage?.totalTokens || 0,
    estimated: usage ? !!usage.estimated : false,
    costUsd: usage ? costOf(prices, provider, model, usage.inputTokens, usage.outputTokens) : null,
    latencyMs: Math.max(0, Math.round(latencyMs || 0)),
    imageCount: imageCount || 0,
    ok: ok ? 1 : 0,
  };
}

function blankRow() {
  return {
    requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    estimatedRequests: 0, costUsd: 0, unpricedRequests: 0, images: 0, latencyMs: 0,
  };
}

function addTo(row, e) {
  row.requests++;
  if (!e.ok) row.failed++;
  row.inputTokens += e.inputTokens || 0;
  row.outputTokens += e.outputTokens || 0;
  row.totalTokens += e.totalTokens || 0;
  if (e.estimated) row.estimatedRequests++;
  if (e.costUsd === null || e.costUsd === undefined) row.unpricedRequests++;
  else row.costUsd += e.costUsd;
  row.images += e.imageCount || 0;
  row.latencyMs += e.latencyMs || 0;
}

// events -> { totals, users: [{userId, ...row, models:[{provider, model, ...row}]}] }
export function aggregateUsage(events) {
  const totals = blankRow();
  const byUser = new Map();
  for (const e of events) {
    addTo(totals, e);
    if (!byUser.has(e.userId)) byUser.set(e.userId, { userId: e.userId, ...blankRow(), models: new Map() });
    const user = byUser.get(e.userId);
    addTo(user, e);
    const key = `${e.provider}/${e.model}`;
    if (!user.models.has(key)) user.models.set(key, { provider: e.provider, model: e.model, ...blankRow() });
    addTo(user.models.get(key), e);
  }
  const users = [...byUser.values()]
    .map((u) => ({ ...u, models: [...u.models.values()].sort((a, b) => b.totalTokens - a.totalTokens) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
  return { totals, users };
}

// ---------------------------------------------------------------------------
// Admin dashboard — a single self-contained page (no external assets, so it
// works on Azure/Render exactly as-is). Dark glass, aurora gradients,
// animated counters, a model-share donut, a per-user leaderboard with a
// metric switcher, live search, expandable user rows and one-click refresh.
// All copy is English. Data is embedded as JSON; refresh re-fetches
// ?format=json with the browser's cached admin credentials.
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function renderUsageHtml(report, rangeLabel, rangeKey = '30d') {
  const data = JSON.stringify(report).replace(/</g, '\\u003c');
  const ranges = [
    ['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['all', 'All time'],
  ].map(([key, label]) =>
    `<a class="pill${key === rangeKey ? ' active' : ''}" href="?range=${key}">${label}</a>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dhanda — Usage Dashboard</title>
<style>
  :root{
    --bg:#07080d; --panel:rgba(255,255,255,.045); --panel2:rgba(255,255,255,.07);
    --line:rgba(255,255,255,.09); --text:#f4f6fb; --muted:#9aa3b8; --faint:#626b82;
    --cyan:#22d3ee; --violet:#a78bfa; --pink:#f472b6; --amber:#fbbf24; --green:#34d399;
    --radius:20px;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  html{scroll-behavior:smooth}
  body{
    font-family:"Inter","Segoe UI",system-ui,-apple-system,sans-serif;
    background:var(--bg);color:var(--text);min-height:100vh;overflow-x:hidden;
    -webkit-font-smoothing:antialiased;
  }
  .aurora{position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden}
  .aurora i{position:absolute;border-radius:50%;filter:blur(90px);opacity:.5;will-change:transform}
  .aurora i:nth-child(1){width:56vw;height:56vw;left:-18vw;top:-24vw;background:radial-gradient(circle,#0e7490,transparent 65%);animation:drift1 26s ease-in-out infinite alternate}
  .aurora i:nth-child(2){width:48vw;height:48vw;right:-16vw;top:-10vw;background:radial-gradient(circle,#6d28d9,transparent 65%);animation:drift2 32s ease-in-out infinite alternate}
  .aurora i:nth-child(3){width:40vw;height:40vw;left:32vw;bottom:-26vw;background:radial-gradient(circle,#9d174d,transparent 65%);opacity:.35;animation:drift1 38s ease-in-out infinite alternate-reverse}
  @keyframes drift1{from{transform:translate(0,0) scale(1)}to{transform:translate(7vw,5vh) scale(1.15)}}
  @keyframes drift2{from{transform:translate(0,0) scale(1.1)}to{transform:translate(-6vw,7vh) scale(.95)}}
  .grain{position:fixed;inset:0;z-index:1;pointer-events:none;opacity:.05;
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='.6'/%3E%3C/svg%3E")}
  main{position:relative;z-index:2;max-width:1240px;margin:0 auto;padding:44px 28px 70px}
  .rise{opacity:0;transform:translateY(22px);animation:rise .9s cubic-bezier(.22,1,.36,1) forwards}
  @keyframes rise{to{opacity:1;transform:none}}
  header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:22px;margin-bottom:30px}
  .eyebrow{letter-spacing:.34em;text-transform:uppercase;font-size:11px;color:var(--cyan);font-weight:700;margin-bottom:12px}
  h1{font-size:clamp(38px,5.4vw,64px);line-height:.98;font-weight:800;letter-spacing:-.03em}
  h1 .grad{background:linear-gradient(92deg,var(--cyan),var(--violet) 55%,var(--pink));
    -webkit-background-clip:text;background-clip:text;color:transparent;
    background-size:200% 100%;animation:shine 7s ease-in-out infinite alternate}
  @keyframes shine{from{background-position:0% 0}to{background-position:100% 0}}
  .sub{color:var(--muted);margin-top:12px;font-size:15px}
  .controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  .pill{color:var(--muted);text-decoration:none;padding:9px 16px;border:1px solid var(--line);
    border-radius:999px;font-size:13px;font-weight:600;background:var(--panel);
    backdrop-filter:blur(12px);transition:all .3s cubic-bezier(.22,1,.36,1)}
  .pill:hover{color:var(--text);transform:translateY(-2px);border-color:rgba(255,255,255,.25)}
  .pill.active{color:#0b0d14;background:linear-gradient(92deg,var(--cyan),var(--violet));border-color:transparent;
    box-shadow:0 8px 30px rgba(34,211,238,.35)}
  button.refresh{cursor:pointer;color:var(--text);padding:9px 16px;border:1px solid var(--line);
    border-radius:999px;font-size:13px;font-weight:600;background:var(--panel);backdrop-filter:blur(12px);
    transition:all .3s;font-family:inherit}
  button.refresh:hover{transform:translateY(-2px);border-color:rgba(255,255,255,.25)}
  button.refresh.spinning svg{animation:spin .8s linear infinite}
  button.refresh svg{vertical-align:-2px;margin-right:6px}
  @keyframes spin{to{transform:rotate(360deg)}}
  .grid{display:grid;gap:16px}
  .kpis{grid-template-columns:repeat(4,1fr);margin-bottom:16px}
  .panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);
    backdrop-filter:blur(18px);padding:24px;position:relative;overflow:hidden;
    transition:transform .45s cubic-bezier(.22,1,.36,1),border-color .45s}
  .panel::before{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;
    background:radial-gradient(420px circle at var(--mx,50%) var(--my,0%),rgba(255,255,255,.09),transparent 45%);
    opacity:0;transition:opacity .4s}
  .panel:hover{transform:translateY(-4px);border-color:rgba(255,255,255,.2)}
  .panel:hover::before{opacity:1}
  .kpi .label{font-size:11px;letter-spacing:.22em;text-transform:uppercase;color:var(--faint);font-weight:700}
  .kpi .value{font-size:clamp(30px,3.4vw,44px);font-weight:800;letter-spacing:-.02em;margin:10px 0 6px;
    font-variant-numeric:tabular-nums}
  .kpi .note{color:var(--muted);font-size:13px}
  .kpi .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;box-shadow:0 0 14px currentColor}
  .cols{grid-template-columns:1.55fr 1fr;margin-bottom:16px}
  .panel h2{font-size:17px;font-weight:750;letter-spacing:-.01em}
  .panel .hint{color:var(--faint);font-size:12.5px;margin-top:4px}
  .panel-head{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;margin-bottom:20px;flex-wrap:wrap}
  .switch{display:flex;background:rgba(0,0,0,.35);border:1px solid var(--line);border-radius:999px;padding:3px}
  .switch button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:12px;font-weight:650;
    padding:6px 13px;border-radius:999px;cursor:pointer;transition:all .3s}
  .switch button.on{background:linear-gradient(92deg,var(--cyan),var(--violet));color:#0b0d14}
  .bar-row{display:grid;grid-template-columns:130px 1fr 110px;gap:14px;align-items:center;padding:9px 0}
  .bar-row .who{font-weight:700;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .track{height:12px;border-radius:999px;background:rgba(255,255,255,.06);overflow:hidden}
  .fill{height:100%;width:0;border-radius:999px;transition:width 1.1s cubic-bezier(.22,1,.36,1);
    background:linear-gradient(90deg,var(--cyan),var(--violet),var(--pink));background-size:200% 100%}
  .bar-row .amt{text-align:right;font-variant-numeric:tabular-nums;font-weight:650;font-size:14px}
  .donut-wrap{display:flex;align-items:center;gap:22px}
  .donut{flex:0 0 auto;transform:rotate(-90deg)}
  .donut circle{fill:none;stroke-width:17;transition:stroke-dasharray 1.2s cubic-bezier(.22,1,.36,1)}
  .legend{flex:1;min-width:0}
  .legend div{display:flex;align-items:center;gap:9px;padding:5px 0;font-size:13px;color:var(--muted)}
  .legend b{color:var(--text);margin-left:auto;font-variant-numeric:tabular-nums}
  .legend .sw{width:10px;height:10px;border-radius:3px;flex:0 0 auto}
  .legend .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .toolbar{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px}
  .search{flex:1;min-width:220px;display:flex;align-items:center;gap:10px;background:rgba(0,0,0,.35);
    border:1px solid var(--line);border-radius:999px;padding:11px 18px;transition:border-color .3s}
  .search:focus-within{border-color:var(--cyan)}
  .search input{flex:1;background:none;border:0;outline:0;color:var(--text);font:inherit;font-size:14px}
  .search input::placeholder{color:var(--faint)}
  select{background:rgba(0,0,0,.35);border:1px solid var(--line);color:var(--text);border-radius:999px;
    padding:11px 16px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;outline:0}
  .user{border:1px solid var(--line);border-radius:16px;margin-bottom:10px;background:rgba(0,0,0,.22);
    overflow:hidden;transition:border-color .3s}
  .user:hover{border-color:rgba(255,255,255,.22)}
  .user-head{width:100%;display:grid;grid-template-columns:44px 1.4fr repeat(4,1fr) 26px;gap:14px;align-items:center;
    padding:16px 18px;background:none;border:0;color:var(--text);font:inherit;cursor:pointer;text-align:left}
  .avatar{width:44px;height:44px;border-radius:14px;display:grid;place-items:center;font-weight:800;font-size:17px;color:#0b0d14}
  .user-head .name{font-weight:750;font-size:16px}
  .user-head .meta{color:var(--faint);font-size:12px;margin-top:2px}
  .stat .v{font-weight:750;font-variant-numeric:tabular-nums}
  .stat .k{color:var(--faint);font-size:11px;text-transform:uppercase;letter-spacing:.14em;margin-top:2px}
  .chev{transition:transform .45s cubic-bezier(.22,1,.36,1);color:var(--muted)}
  .user.open .chev{transform:rotate(180deg)}
  .models{max-height:0;overflow:hidden;transition:max-height .55s cubic-bezier(.22,1,.36,1)}
  .user.open .models{max-height:640px}
  table{width:100%;border-collapse:collapse;font-size:13.5px}
  th{color:var(--faint);text-transform:uppercase;letter-spacing:.14em;font-size:10.5px;text-align:right;
    padding:10px 18px;border-top:1px solid var(--line)}
  th:first-child{text-align:left}
  td{padding:11px 18px;text-align:right;font-variant-numeric:tabular-nums;color:var(--muted);
    border-top:1px solid rgba(255,255,255,.045)}
  td:first-child{text-align:left;color:var(--text);font-weight:600}
  tbody tr{transition:background .25s}
  tbody tr:hover{background:rgba(255,255,255,.04)}
  .tag{font-size:10px;font-weight:700;letter-spacing:.08em;padding:2px 7px;border-radius:999px;
    background:rgba(251,191,36,.14);color:var(--amber);margin-left:8px;vertical-align:1px}
  .empty{text-align:center;padding:56px 20px;color:var(--muted)}
  .empty .big{font-size:21px;font-weight:750;color:var(--text);margin-bottom:8px}
  footer{color:var(--faint);font-size:12.5px;line-height:1.7;margin-top:26px;max-width:820px}
  .toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,80px);z-index:9;
    background:rgba(16,19,28,.92);border:1px solid var(--line);color:var(--text);
    padding:12px 20px;border-radius:999px;font-size:13.5px;font-weight:600;backdrop-filter:blur(14px);
    transition:transform .5s cubic-bezier(.22,1,.36,1);box-shadow:0 18px 50px rgba(0,0,0,.5)}
  .toast.show{transform:translate(-50%,0)}
  @media(max-width:980px){.kpis{grid-template-columns:repeat(2,1fr)}.cols{grid-template-columns:1fr}
    .user-head{grid-template-columns:44px 1fr 1fr 26px}.user-head .hide-m{display:none}}
  @media(max-width:560px){main{padding:30px 16px 56px}.kpis{grid-template-columns:1fr 1fr}
    .bar-row{grid-template-columns:92px 1fr 84px}.donut-wrap{flex-direction:column;align-items:flex-start}}
  @media(prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style>
</head>
<body>
<div class="aurora"><i></i><i></i><i></i></div>
<div class="grain"></div>
<main>
  <header class="rise">
    <div>
      <div class="eyebrow">Dhanda · Admin</div>
      <h1>Every token,<br><span class="grad">beautifully accounted.</span></h1>
      <p class="sub">Who used what, on which model, and what it cost — ${esc(rangeLabel.toLowerCase())}.</p>
    </div>
    <div class="controls">
      ${ranges}
      <button class="refresh" id="refresh" type="button">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/></svg>Refresh
      </button>
    </div>
  </header>

  <section class="grid kpis rise" style="animation-delay:.08s" id="kpis"></section>

  <section class="grid cols rise" style="animation-delay:.16s">
    <div class="panel">
      <div class="panel-head">
        <div><h2>Leaderboard</h2><p class="hint">Ranked by the selected metric. Hover a bar for the exact figure.</p></div>
        <div class="switch" id="metricSwitch">
          <button type="button" data-metric="totalTokens" class="on">Tokens</button>
          <button type="button" data-metric="requests">Requests</button>
          <button type="button" data-metric="costUsd">Cost</button>
        </div>
      </div>
      <div id="bars"></div>
    </div>
    <div class="panel">
      <div class="panel-head">
        <div><h2>Model share</h2><p class="hint">Share of all tokens, by model.</p></div>
      </div>
      <div id="donut"></div>
    </div>
  </section>

  <section class="panel rise" style="animation-delay:.24s">
    <div class="panel-head">
      <div><h2>Users</h2><p class="hint">Click a user to expand their model-by-model breakdown.</p></div>
    </div>
    <div class="toolbar">
      <label class="search">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#626b82" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="search" type="search" placeholder="Search users or models…" autocomplete="off">
      </label>
      <select id="sort" aria-label="Sort users">
        <option value="totalTokens">Sort · Tokens</option>
        <option value="requests">Sort · Requests</option>
        <option value="costUsd">Sort · Cost</option>
        <option value="userId">Sort · Name</option>
      </select>
    </div>
    <div id="users"></div>
  </section>

  <footer>
    Cost is an estimate from published per-token prices; the provider dashboard remains the
    source of truth for billing. Models without a configured price are counted separately as
    “unpriced” instead of being shown as $0. Token counts marked <b>est.</b> come from providers
    that do not report usage, so they are approximated from text length. Message content is
    never stored — only these numbers. Tracking began on 29 December 2026.
  </footer>
</main>
<div class="toast" id="toast"></div>

<script>
var REPORT = ${data};
var RANGE = ${JSON.stringify(rangeKey)};
var metric = 'totalTokens';
var COLORS = ['#22d3ee','#a78bfa','#f472b6','#fbbf24','#34d399','#60a5fa','#fb7185','#a3e635'];
var openUsers = {};

function esc(s){return String(s).replace(/[&<>"']/g,function(c){
  return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function fmt(n){return Math.round(Number(n)||0).toLocaleString('en-IN');}
function compact(n){
  n = Number(n)||0;
  if (Math.abs(n) >= 1e9) return (n/1e9).toFixed(2) + 'B';
  if (Math.abs(n) >= 1e6) return (n/1e6).toFixed(2) + 'M';
  if (Math.abs(n) >= 1e3) return (n/1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
function money(n){return '$' + (Number(n)||0).toFixed(4);}
function metricValue(row){return metric === 'costUsd' ? row.costUsd : row[metric];}
function metricText(row){
  if (metric === 'costUsd') return money(row.costUsd);
  return compact(row[metric]);
}

function countUp(el, target, format){
  var start = null, dur = 1100;
  function step(t){
    if (!start) start = t;
    var p = Math.min(1, (t - start) / dur);
    var eased = 1 - Math.pow(1 - p, 4);
    el.textContent = format(target * eased);
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function renderKpis(){
  var t = REPORT.totals;
  var avg = t.requests ? Math.round(t.latencyMs / t.requests) : 0;
  var cards = [
    {label:'Requests', color:'#22d3ee', value:t.requests, format:fmt,
     note:t.failed + ' failed · ' + REPORT.users.length + ' active users'},
    {label:'Total tokens', color:'#a78bfa', value:t.totalTokens, format:compact,
     note:fmt(t.inputTokens) + ' in · ' + fmt(t.outputTokens) + ' out'},
    {label:'Estimated cost', color:'#f472b6', value:t.costUsd, format:money,
     note:t.unpricedRequests ? t.unpricedRequests + ' requests unpriced' : 'all requests priced'},
    {label:'Avg response', color:'#34d399', value:avg, format:function(n){return fmt(n) + ' ms';},
     note:t.images + ' screenshots attached'}
  ];
  var host = document.getElementById('kpis');
  host.innerHTML = cards.map(function(c, i){
    return '<div class="panel kpi"><div class="label"><span class="dot" style="color:' + c.color +
      ';background:' + c.color + '"></span>' + c.label + '</div>' +
      '<div class="value" data-kpi="' + i + '">0</div>' +
      '<div class="note">' + esc(c.note) + '</div></div>';
  }).join('');
  cards.forEach(function(c, i){
    countUp(host.querySelector('[data-kpi="' + i + '"]'), c.value, c.format);
  });
  bindGlow(host);
}

function renderBars(){
  var host = document.getElementById('bars');
  var users = REPORT.users.slice().sort(function(a,b){return metricValue(b) - metricValue(a);});
  if (!users.length){ host.innerHTML = emptyHtml(); return; }
  var max = Math.max.apply(null, users.map(metricValue).concat([1]));
  host.innerHTML = users.map(function(u){
    var pct = Math.max(1.5, metricValue(u) / max * 100);
    return '<div class="bar-row" title="' + esc(u.userId) + ' — ' + esc(metricText(u)) + '">' +
      '<div class="who">' + esc(u.userId) + '</div>' +
      '<div class="track"><div class="fill" data-w="' + pct + '"></div></div>' +
      '<div class="amt">' + esc(metricText(u)) + '</div></div>';
  }).join('');
  requestAnimationFrame(function(){
    host.querySelectorAll('.fill').forEach(function(f){ f.style.width = f.dataset.w + '%'; });
  });
}

function renderDonut(){
  var host = document.getElementById('donut');
  var byModel = {};
  REPORT.users.forEach(function(u){
    u.models.forEach(function(m){
      var key = m.provider + '/' + m.model;
      byModel[key] = (byModel[key] || 0) + m.totalTokens;
    });
  });
  var rows = Object.keys(byModel).map(function(k){return {name:k, tokens:byModel[k]};})
    .sort(function(a,b){return b.tokens - a.tokens;});
  var total = rows.reduce(function(s,r){return s + r.tokens;}, 0);
  if (!rows.length || !total){ host.innerHTML = emptyHtml(); return; }
  var R = 74, C = 2 * Math.PI * R, offset = 0;
  var circles = rows.map(function(r, i){
    var frac = r.tokens / total;
    var seg = '<circle cx="95" cy="95" r="' + R + '" stroke="' + COLORS[i % COLORS.length] +
      '" stroke-dasharray="0 ' + C + '" data-dash="' + (frac * C) + ' ' + C +
      '" stroke-dashoffset="' + (-offset * C) + '"></circle>';
    offset += frac;
    return seg;
  }).join('');
  var legend = rows.map(function(r, i){
    return '<div><span class="sw" style="background:' + COLORS[i % COLORS.length] + '"></span>' +
      '<span class="name" title="' + esc(r.name) + '">' + esc(r.name) + '</span>' +
      '<b>' + Math.round(r.tokens / total * 100) + '%</b></div>';
  }).join('');
  host.innerHTML = '<div class="donut-wrap"><svg class="donut" width="190" height="190" viewBox="0 0 190 190">' +
    '<circle cx="95" cy="95" r="' + R + '" stroke="rgba(255,255,255,.06)"></circle>' + circles +
    '</svg><div class="legend">' + legend + '</div></div>';
  requestAnimationFrame(function(){
    host.querySelectorAll('circle[data-dash]').forEach(function(c){
      c.setAttribute('stroke-dasharray', c.dataset.dash);
    });
  });
}

function emptyHtml(){
  return '<div class="empty"><div class="big">Nothing here yet</div>' +
    'No requests were recorded in this period. As soon as someone chats, this page fills up.</div>';
}

function avatarColor(name){
  var h = 0;
  for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

function renderUsers(){
  var host = document.getElementById('users');
  var q = document.getElementById('search').value.trim().toLowerCase();
  var sortKey = document.getElementById('sort').value;
  var users = REPORT.users.filter(function(u){
    if (!q) return true;
    if (u.userId.toLowerCase().indexOf(q) >= 0) return true;
    return u.models.some(function(m){
      return (m.provider + '/' + m.model).toLowerCase().indexOf(q) >= 0;
    });
  }).sort(function(a,b){
    if (sortKey === 'userId') return a.userId.localeCompare(b.userId);
    return b[sortKey] - a[sortKey];
  });
  if (!users.length){ host.innerHTML = emptyHtml(); return; }
  host.innerHTML = users.map(function(u){
    var avg = u.requests ? Math.round(u.latencyMs / u.requests) : 0;
    var rows = u.models.map(function(m){
      var mAvg = m.requests ? Math.round(m.latencyMs / m.requests) : 0;
      var cost = m.unpricedRequests && !m.costUsd ? 'unpriced' : money(m.costUsd);
      return '<tr><td>' + esc(m.provider) + '/' + esc(m.model) +
        (m.estimatedRequests ? '<span class="tag">EST.</span>' : '') + '</td>' +
        '<td>' + fmt(m.requests) + '</td><td>' + fmt(m.failed) + '</td>' +
        '<td>' + fmt(m.inputTokens) + '</td><td>' + fmt(m.outputTokens) + '</td>' +
        '<td>' + fmt(m.totalTokens) + '</td><td>' + esc(cost) + '</td>' +
        '<td>' + fmt(m.images) + '</td><td>' + fmt(mAvg) + ' ms</td></tr>';
    }).join('');
    return '<div class="user' + (openUsers[u.userId] ? ' open' : '') + '">' +
      '<button type="button" class="user-head" data-user="' + esc(u.userId) + '">' +
      '<span class="avatar" style="background:' + avatarColor(u.userId) + '">' +
        esc(u.userId.slice(0,1).toUpperCase()) + '</span>' +
      '<span><span class="name">' + esc(u.userId) + '</span>' +
      '<div class="meta">' + u.models.length + ' models · ' + u.failed + ' failed</div></span>' +
      '<span class="stat"><div class="v">' + fmt(u.requests) + '</div><div class="k">Requests</div></span>' +
      '<span class="stat"><div class="v">' + compact(u.totalTokens) + '</div><div class="k">Tokens</div></span>' +
      '<span class="stat hide-m"><div class="v">' + money(u.costUsd) + '</div><div class="k">Cost</div></span>' +
      '<span class="stat hide-m"><div class="v">' + fmt(avg) + ' ms</div><div class="k">Avg time</div></span>' +
      '<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>' +
      '</button>' +
      '<div class="models"><table><thead><tr><th>Model</th><th>Requests</th><th>Failed</th>' +
      '<th>Input</th><th>Output</th><th>Total</th><th>Cost</th><th>Shots</th><th>Avg</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div></div>';
  }).join('');
  host.querySelectorAll('.user-head').forEach(function(btn){
    btn.addEventListener('click', function(){
      var id = btn.dataset.user;
      openUsers[id] = !openUsers[id];
      btn.parentElement.classList.toggle('open', !!openUsers[id]);
    });
  });
}

function bindGlow(scope){
  scope.querySelectorAll('.panel').forEach(function(p){
    p.addEventListener('pointermove', function(e){
      var r = p.getBoundingClientRect();
      p.style.setProperty('--mx', (e.clientX - r.left) + 'px');
      p.style.setProperty('--my', (e.clientY - r.top) + 'px');
    });
  });
}

function toast(msg){
  var t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(function(){ t.classList.remove('show'); }, 2600);
}

function renderAll(){
  renderKpis();
  renderBars();
  renderDonut();
  renderUsers();
}

document.getElementById('metricSwitch').addEventListener('click', function(e){
  var btn = e.target.closest('button[data-metric]');
  if (!btn) return;
  metric = btn.dataset.metric;
  this.querySelectorAll('button').forEach(function(b){ b.classList.toggle('on', b === btn); });
  renderBars();
});
document.getElementById('search').addEventListener('input', renderUsers);
document.getElementById('sort').addEventListener('change', renderUsers);
document.getElementById('refresh').addEventListener('click', function(){
  var btn = this;
  btn.classList.add('spinning');
  fetch('?range=' + RANGE + '&format=json', {credentials:'same-origin'})
    .then(function(r){ if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function(data){
      REPORT = data;
      renderAll();
      toast('Dashboard updated — ' + fmt(REPORT.totals.requests) + ' requests in view.');
    })
    .catch(function(){ toast('Refresh failed. Check your connection and try again.'); })
    .finally(function(){ btn.classList.remove('spinning'); });
});

bindGlow(document);
renderAll();
</script>
</body>
</html>`;
}
