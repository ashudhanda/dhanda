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

// Aakhri user message ka text — dashboard ke "Recent prompts" ke liye.
// 4000 characters par kaat dete hain taaki database phule nahi.
// DHANDA_PROMPT_LOG=0 set ho to server prompt bhejta hi nahi.
export function extractPrompt(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    let text = textOf(m.content).trim();
    const images = Array.isArray(m.content)
      ? m.content.filter((part) => part && part.type === 'image_url').length : 0;
    if (images) text = (text ? text + ' ' : '') + `[${images} screenshot${images > 1 ? 's' : ''}]`;
    return text.slice(0, 4000);
  }
  return '';
}

// Aakhri user message ke screenshots (data URL). Bahut badi image
// (2.5 MB se zyada text) store nahi hoti — database bachana hai,
// count phir bhi record hota hai.
export function extractImages(messages) {
  if (!Array.isArray(messages)) return [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
    return m.content
      .filter((part) => part && part.type === 'image_url'
        && typeof part.image_url?.url === 'string'
        && part.image_url.url.startsWith('data:image/')
        && part.image_url.url.length <= 2_500_000)
      .slice(0, 8)
      .map((part) => part.image_url.url);
  }
  return [];
}

export function buildEvent({ userId, provider, model, usage, prices, latencyMs, imageCount, ok, retries, prompt, images }) {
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
    retries: retries || 0,
    prompt: prompt || '',
    images: images || [],
    ok: ok ? 1 : 0,
  };
}

function blankRow() {
  return {
    requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    estimatedRequests: 0, costUsd: 0, unpricedRequests: 0, images: 0, latencyMs: 0, retries: 0,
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
  row.retries += e.retries || 0;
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
  const recentPrompts = events
    .filter((e) => e.prompt)
    .slice(-50)
    .reverse()
    .map((e) => ({
      ts: e.ts, userId: e.userId, provider: e.provider, model: e.model,
      prompt: e.prompt, ok: e.ok, retries: e.retries || 0,
      totalTokens: e.totalTokens || 0,
    }));
  return { totals, users, recentPrompts };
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
    --paper:#f7f4ec; --paper2:#fffdf7; --ink:#1c1a15; --muted:#6f6a5c; --faint:#a39c8a;
    --line:#ddd5c3; --line2:#c9c0aa; --accent:#c2410c; --green:#3f6212; --blue:#1e40af;
    --radius:6px;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  html{scroll-behavior:smooth}
  body{
    font-family:"Helvetica Neue",Helvetica,Arial,system-ui,sans-serif;
    background:var(--paper);color:var(--ink);min-height:100vh;
    -webkit-font-smoothing:antialiased;
    background-image:linear-gradient(rgba(28,26,21,.035) 1px,transparent 1px);
    background-size:100% 34px;
  }
  .aurora,.grain{display:none}
  main{position:relative;max-width:1180px;margin:0 auto;padding:40px 30px 70px}
  .rise{opacity:0;transform:translateY(10px);animation:rise .7s ease forwards}
  @keyframes rise{to{opacity:1;transform:none}}
  header{border-top:3px solid var(--ink);border-bottom:1px solid var(--ink);
    padding:22px 0 20px;margin-bottom:26px;
    display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:20px}
  .eyebrow{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
    letter-spacing:.28em;text-transform:uppercase;font-size:11px;color:var(--accent);
    font-weight:700;margin-bottom:10px}
  h1{font-family:Georgia,"Times New Roman",serif;font-weight:400;
    font-size:clamp(40px,5.6vw,68px);line-height:.98;letter-spacing:-.015em}
  h1 .grad{font-style:italic;color:var(--accent)}
  .sub{color:var(--muted);margin-top:12px;font-size:15px;max-width:520px;line-height:1.55}
  .controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .pill{color:var(--muted);text-decoration:none;padding:8px 14px;border:1px solid var(--line2);
    border-radius:999px;font-size:13px;font-weight:600;background:transparent;
    transition:all .25s}
  .pill:hover{color:var(--ink);border-color:var(--ink)}
  .pill.active{color:var(--paper);background:var(--ink);border-color:var(--ink)}
  button.refresh{cursor:pointer;color:var(--ink);padding:8px 14px;border:1px solid var(--line2);
    border-radius:999px;font-size:13px;font-weight:600;background:transparent;
    transition:all .25s;font-family:inherit}
  button.refresh:hover{border-color:var(--ink)}
  button.refresh.spinning svg{animation:spin .8s linear infinite}
  button.refresh svg{vertical-align:-2px;margin-right:6px}
  @keyframes spin{to{transform:rotate(360deg)}}
  .grid{display:grid;gap:0}
  .kpis{grid-template-columns:repeat(4,1fr);margin-bottom:26px;
    border-top:1px solid var(--line2);border-bottom:1px solid var(--line2)}
  .panel{background:transparent;border:0;border-radius:0;padding:0;position:relative}
  .kpi{padding:20px 22px 18px;border-left:1px solid var(--line)}
  .kpi:first-child{border-left:0;padding-left:2px}
  .kpi .label{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:10.5px;
    letter-spacing:.22em;text-transform:uppercase;color:var(--faint);font-weight:700}
  .kpi .value{font-family:Georgia,"Times New Roman",serif;
    font-size:clamp(34px,3.6vw,48px);font-weight:400;letter-spacing:-.02em;margin:8px 0 4px;
    font-variant-numeric:tabular-nums}
  .kpi .note{color:var(--muted);font-size:13px}
  .kpi .dot{display:none}
  .cols{grid-template-columns:1.55fr 1fr;gap:44px;margin-bottom:30px}
  .panel h2{font-family:Georgia,"Times New Roman",serif;font-size:24px;font-weight:400;letter-spacing:-.01em}
  .panel h2::before{content:"§ ";color:var(--accent)}
  .panel .hint{color:var(--faint);font-size:12.5px;margin-top:4px}
  .panel-head{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;
    margin-bottom:16px;flex-wrap:wrap;border-bottom:1px solid var(--ink);padding-bottom:12px}
  .switch{display:flex;border:1px solid var(--line2);border-radius:999px;padding:2px;background:var(--paper2)}
  .switch button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:12px;font-weight:650;
    padding:5px 12px;border-radius:999px;cursor:pointer;transition:all .25s}
  .switch button.on{background:var(--ink);color:var(--paper)}
  .bar-row{display:grid;grid-template-columns:130px 1fr 104px;gap:14px;align-items:center;
    padding:10px 0;border-bottom:1px dotted var(--line2)}
  .bar-row .who{font-weight:700;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .track{height:9px;background:rgba(28,26,21,.08);border-radius:2px;overflow:hidden}
  .fill{height:100%;width:0;border-radius:2px;transition:width 1s cubic-bezier(.22,1,.36,1);
    background:var(--ink)}
  .bar-row:first-child .fill{background:var(--accent)}
  .bar-row .amt{text-align:right;font-variant-numeric:tabular-nums;font-weight:650;font-size:14px;
    font-family:ui-monospace,Menlo,Consolas,monospace}
  .donut-wrap{display:flex;align-items:center;gap:22px}
  .donut{flex:0 0 auto;transform:rotate(-90deg)}
  .donut circle{fill:none;stroke-width:15;transition:stroke-dasharray 1.1s cubic-bezier(.22,1,.36,1)}
  .legend{flex:1;min-width:0}
  .legend div{display:flex;align-items:center;gap:9px;padding:5px 0;font-size:13px;color:var(--muted);
    border-bottom:1px dotted var(--line)}
  .legend b{color:var(--ink);margin-left:auto;font-variant-numeric:tabular-nums;
    font-family:ui-monospace,Menlo,Consolas,monospace}
  .legend .sw{width:10px;height:10px;border-radius:2px;flex:0 0 auto}
  .legend .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .toolbar{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px}
  .search{flex:1;min-width:220px;display:flex;align-items:center;gap:10px;background:var(--paper2);
    border:1px solid var(--line2);border-radius:999px;padding:10px 17px;transition:border-color .25s}
  .search:focus-within{border-color:var(--ink)}
  .search input{flex:1;background:none;border:0;outline:0;color:var(--ink);font:inherit;font-size:14px}
  .search input::placeholder{color:var(--faint)}
  select{background:var(--paper2);border:1px solid var(--line2);color:var(--ink);border-radius:999px;
    padding:10px 15px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;outline:0}
  .user{border-bottom:1px solid var(--line);transition:background .25s}
  .user:first-of-type{border-top:1px solid var(--line2)}
  .user:hover{background:rgba(255,253,247,.75)}
  .user-head{width:100%;display:grid;grid-template-columns:44px 1.4fr repeat(4,1fr) auto 26px;gap:14px;align-items:center;
    padding:15px 10px;background:none;border:0;color:var(--ink);font:inherit;cursor:pointer;text-align:left}
  .avatar{width:42px;height:42px;border-radius:50%;display:grid;place-items:center;
    font-family:Georgia,serif;font-style:italic;font-size:18px;color:var(--paper);
    border:1px solid rgba(28,26,21,.25)}
  .user-head .name{font-weight:750;font-size:16px}
  .user-head .meta{color:var(--faint);font-size:12px;margin-top:2px}
  .stat .v{font-weight:700;font-variant-numeric:tabular-nums;
    font-family:ui-monospace,Menlo,Consolas,monospace;font-size:14.5px}
  .stat .k{color:var(--faint);font-size:10.5px;text-transform:uppercase;letter-spacing:.14em;margin-top:2px}
  .chev{transition:transform .4s;color:var(--muted)}
  .user.open .chev{transform:rotate(180deg)}
  .models{max-height:0;overflow:hidden;transition:max-height .5s cubic-bezier(.22,1,.36,1)}
  .user.open .models{max-height:640px}
  table{width:100%;border-collapse:collapse;font-size:13.5px;margin-bottom:14px}
  th{color:var(--faint);text-transform:uppercase;letter-spacing:.14em;font-size:10.5px;text-align:right;
    padding:9px 12px;border-top:1px solid var(--line2);border-bottom:1px solid var(--line2)}
  th:first-child{text-align:left}
  td{padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums;color:var(--muted);
    border-bottom:1px dotted var(--line);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px}
  td:first-child{text-align:left;color:var(--ink);font-weight:600;font-family:inherit}
  tbody tr{transition:background .2s}
  tbody tr:hover{background:rgba(194,65,12,.05)}
  .tag{font-size:9.5px;font-weight:700;letter-spacing:.08em;padding:2px 7px;border-radius:999px;
    border:1px solid var(--accent);color:var(--accent);margin-left:8px;vertical-align:1px}
  .empty{text-align:center;padding:52px 20px;color:var(--muted)}
  .empty .big{font-family:Georgia,serif;font-style:italic;font-size:24px;color:var(--ink);margin-bottom:8px}
  .prompt-row{display:grid;grid-template-columns:150px 1fr;gap:18px;padding:14px 10px;
    border-bottom:1px dotted var(--line2);transition:background .25s}
  .prompt-row:hover{background:rgba(255,253,247,.8)}
  .prompt-row .when{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;color:var(--faint);line-height:1.6}
  .prompt-row .when b{display:block;color:var(--ink);font-size:13.5px;font-family:inherit}
  .prompt-row .text{font-size:14.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word;
    display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;cursor:pointer}
  .prompt-row.open .text{-webkit-line-clamp:unset}
  .prompt-row .tags{margin-top:6px;font-size:11.5px;color:var(--faint);
    font-family:ui-monospace,Menlo,Consolas,monospace}
  .prompt-row .fail{color:var(--accent);font-weight:700}
  @media(max-width:560px){.prompt-row{grid-template-columns:1fr;gap:6px}}
  footer{color:var(--muted);font-size:12.5px;line-height:1.75;margin-top:30px;max-width:780px;
    border-top:1px solid var(--line2);padding-top:16px}
  footer::before{content:"Notes — ";font-family:Georgia,serif;font-style:italic;color:var(--ink)}
  .details-btn{font-size:12px;font-weight:700;color:var(--accent);border:1px solid var(--accent);
    border-radius:999px;padding:6px 13px;white-space:nowrap;transition:all .25s}
  .details-btn:hover{background:var(--accent);color:var(--paper)}
  .drawer-back{position:fixed;inset:0;background:rgba(28,26,21,.45);z-index:20;opacity:0;
    pointer-events:none;transition:opacity .35s}
  .drawer-back.show{opacity:1;pointer-events:auto}
  .drawer{position:fixed;top:0;right:0;height:100dvh;width:min(620px,94vw);z-index:21;
    background:var(--paper);border-left:1px solid var(--ink);overflow-y:auto;
    transform:translateX(102%);transition:transform .5s cubic-bezier(.22,1,.36,1);
    padding:30px 30px 50px;box-shadow:-24px 0 60px rgba(28,26,21,.22)}
  .drawer.show{transform:none}
  .drawer .close{position:sticky;top:0;float:right;cursor:pointer;background:var(--ink);color:var(--paper);
    border:0;border-radius:999px;width:36px;height:36px;font-size:16px;line-height:1}
  .drawer h2{font-family:Georgia,"Times New Roman",serif;font-size:34px;font-weight:400}
  .drawer h2 em{color:var(--accent)}
  .drawer h3{font-family:Georgia,serif;font-size:20px;font-weight:400;margin:28px 0 6px;
    border-bottom:1px solid var(--ink);padding-bottom:8px}
  .drawer .hint{color:var(--faint);font-size:12.5px}
  .shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin-top:14px}
  .shots figure{border:1px solid var(--line2);background:var(--paper2);padding:6px;cursor:zoom-in;
    transition:transform .3s}
  .shots figure:hover{transform:translateY(-3px) rotate(-.5deg)}
  .shots img{width:100%;height:110px;object-fit:cover;display:block;background:#eee}
  .shots figcaption{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:10.5px;
    color:var(--faint);padding:6px 2px 2px}
  .lightbox{position:fixed;inset:0;z-index:30;background:rgba(20,18,14,.92);display:none;
    place-items:center;padding:28px;cursor:zoom-out}
  .lightbox.show{display:grid}
  .lightbox img{max-width:100%;max-height:100%;box-shadow:0 30px 90px rgba(0,0,0,.6)}
  .manage{display:grid;grid-template-columns:1fr 1.2fr;gap:34px}
  @media(max-width:820px){.manage{grid-template-columns:1fr}}
  .field{margin-bottom:14px}
  .field label{display:block;font-size:11px;letter-spacing:.14em;text-transform:uppercase;
    color:var(--faint);font-weight:700;margin-bottom:6px}
  .field input[type=text],.field input[type=password]{width:100%;background:var(--paper2);
    border:1px solid var(--line2);border-radius:10px;padding:11px 14px;font:inherit;font-size:14.5px;
    color:var(--ink);outline:none;transition:border-color .25s}
  .field input:focus{border-color:var(--accent)}
  .grants{display:flex;flex-wrap:wrap;gap:7px}
  .grant{font-size:12px;border:1px solid var(--line2);border-radius:999px;padding:5px 11px;
    cursor:pointer;user-select:none;transition:all .2s;color:var(--muted)}
  .grant input{display:none}
  .grant.on{background:var(--ink);color:var(--paper);border-color:var(--ink)}
  .btn{background:var(--accent);color:#fff8f0;border:0;border-radius:999px;padding:11px 22px;
    font:inherit;font-size:14px;font-weight:700;cursor:pointer;transition:transform .2s,opacity .2s}
  .btn:hover{transform:translateY(-1px)}
  .btn:disabled{opacity:.5;cursor:wait;transform:none}
  .btn.ghost{background:transparent;color:var(--accent);border:1px solid var(--accent);
    padding:7px 15px;font-size:12.5px}
  .acct{display:flex;align-items:center;gap:12px;padding:12px 10px;border-bottom:1px dotted var(--line2)}
  .acct .who{flex:1;min-width:0}
  .acct .who b{font-size:15px}
  .acct .who .meta{font-size:11.5px;color:var(--faint);
    font-family:ui-monospace,Menlo,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .acct .reset{display:none;gap:8px;align-items:center}
  .acct.resetting .reset{display:flex}
  .acct-access{display:none;padding:4px 10px 16px;border-bottom:1px dotted var(--line2)}
  .acct-access.show{display:block}
  .acct-access .row{display:flex;gap:10px;align-items:center;margin-top:12px}
  .acct .reset input{background:var(--paper2);border:1px solid var(--line2);border-radius:9px;
    padding:8px 11px;font:inherit;font-size:13.5px;color:var(--ink);outline:none;width:170px}
  .total-users{font-family:Georgia,serif;font-size:44px;line-height:1}
  .total-users small{font-size:14px;color:var(--faint);font-family:inherit}
  .modes{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
  .mode{border:1px solid var(--line2);border-radius:999px;padding:8px 16px;cursor:pointer;
    font-size:13.5px;font-weight:600;color:var(--muted);transition:all .2s;user-select:none}
  .mode input{display:none}
  .mode.on{background:var(--ink);color:var(--paper);border-color:var(--ink)}
  textarea.instructions{width:100%;min-height:260px;background:var(--paper2);
    border:1px solid var(--line2);border-radius:12px;padding:16px;font:inherit;font-size:14px;
    line-height:1.65;color:var(--ink);outline:none;resize:vertical}
  textarea.instructions:focus{border-color:var(--accent)}
  textarea.instructions:disabled{opacity:.45}
  .toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,80px);z-index:9;
    background:var(--ink);color:var(--paper);
    padding:12px 20px;border-radius:999px;font-size:13.5px;font-weight:600;
    transition:transform .45s cubic-bezier(.22,1,.36,1);box-shadow:0 14px 36px rgba(28,26,21,.28)}
  .toast.show{transform:translate(-50%,0)}
  @media(max-width:980px){.kpis{grid-template-columns:repeat(2,1fr)}
    .kpi:nth-child(3){border-left:0;padding-left:2px}
    .cols{grid-template-columns:1fr;gap:30px}
    .user-head{grid-template-columns:44px 1fr 1fr auto 26px}.user-head .hide-m{display:none}}
  @media(max-width:560px){main{padding:26px 16px 56px}
    .bar-row{grid-template-columns:92px 1fr 84px}.donut-wrap{flex-direction:column;align-items:flex-start}}
  @media(prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style>
</head>
<body>
<main>
  <header class="rise">
    <div>
      <div class="eyebrow">Dhanda — The Usage Ledger</div>
      <h1>The usage <span class="grad">ledger.</span></h1>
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
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#a39c8a" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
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

  <section class="panel rise" style="animation-delay:.3s;margin-top:34px">
    <div class="panel-head">
      <div><h2>Recent prompts</h2><p class="hint">The last 50 prompts in this period, newest first. Click one to read it in full. The search box above filters these too.</p></div>
    </div>
    <div id="prompts"></div>
  </section>

  <section class="panel rise" style="animation-delay:.36s;margin-top:34px">
    <div class="panel-head">
      <div><h2>Users &amp; access</h2><p class="hint">Create accounts, choose which providers each person may use, and reset a forgotten password. Changes apply at once — no restart.</p></div>
      <div class="total-users" id="totalUsers">– <small>total users</small></div>
    </div>
    <div class="manage">
      <div>
        <div class="field"><label for="newId">New user id</label>
          <input type="text" id="newId" placeholder="e.g. rahul" autocomplete="off"></div>
        <div class="field"><label for="newPw">Password</label>
          <input type="password" id="newPw" placeholder="At least 6 characters" autocomplete="new-password"></div>
        <div class="field"><label>Providers this user may use</label>
          <div class="grants" id="newGrants"></div></div>
        <button class="btn" id="addUser" type="button">Add user</button>
      </div>
      <div id="accounts"><p class="hint">Loading accounts…</p></div>
    </div>
  </section>

  <section class="panel rise" style="animation-delay:.42s;margin-top:34px">
    <div class="panel-head">
      <div><h2>Instructions</h2><p class="hint">What Dhanda is told before every chat. Write your own, use the strict rules, or turn instructions off completely to test the raw model. Applies to every user, at once.</p></div>
    </div>
    <div class="modes" id="instructionModes">
      <label class="mode" data-mode="strict"><input type="radio" name="imode" value="strict">Strict rules</label>
      <label class="mode" data-mode="custom"><input type="radio" name="imode" value="custom">My instruction</label>
      <label class="mode" data-mode="off"><input type="radio" name="imode" value="off">Off — no instructions</label>
    </div>
    <textarea class="instructions" id="instructionText" spellcheck="false"></textarea>
    <div style="display:flex;gap:10px;align-items:center;margin-top:14px;flex-wrap:wrap">
      <button class="btn" id="saveInstructions" type="button">Save instructions</button>
      <button class="btn ghost" id="resetInstructions" type="button">Restore strict rules text</button>
      <span class="hint" id="instructionState"></span>
    </div>
  </section>

  <footer>
    Cost is an estimate from published per-token prices; the provider dashboard remains the
    source of truth for billing. Models without a configured price are counted separately as
    “unpriced” instead of being shown as $0. Token counts marked <b>est.</b> come from providers
    that do not report usage, so they are approximated from text length. Prompts are stored for this admin view (last user message, up to 4,000 characters);
    set DHANDA_PROMPT_LOG=0 on the server to stop storing them. Tracking began on 29 December 2026.
  </footer>
</main>
<div class="drawer-back" id="drawerBack"></div>
<aside class="drawer" id="drawer" aria-hidden="true">
  <button class="close" id="drawerClose" type="button" aria-label="Close">×</button>
  <div id="drawerBody"></div>
</aside>
<div class="lightbox" id="lightbox"><img alt="Screenshot, full size"></div>
<div class="toast" id="toast"></div>

<script>
var REPORT = ${data};
var RANGE = ${JSON.stringify(rangeKey)};
var metric = 'totalTokens';
var COLORS = ['#c2410c','#1c1a15','#3f6212','#1e40af','#a16207','#7c2d12','#365314','#713f12'];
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
     note:t.failed + ' failed · ' + (t.retries||0) + ' rate-limit retries · ' + REPORT.users.length + ' active users'},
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
    '<circle cx="95" cy="95" r="' + R + '" stroke="rgba(28,26,21,.08)"></circle>' + circles +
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
      '<div class="meta">' + u.models.length + ' models · ' + u.failed + ' failed' +
        (u.retries ? ' · ' + u.retries + ' rate-limit retries' : '') + '</div></span>' +
      '<span class="stat"><div class="v">' + fmt(u.requests) + '</div><div class="k">Requests</div></span>' +
      '<span class="stat"><div class="v">' + compact(u.totalTokens) + '</div><div class="k">Tokens</div></span>' +
      '<span class="stat hide-m"><div class="v">' + money(u.costUsd) + '</div><div class="k">Cost</div></span>' +
      '<span class="stat hide-m"><div class="v">' + fmt(avg) + ' ms</div><div class="k">Avg time</div></span>' +
      '<span class="details-btn" data-details="' + esc(u.userId) + '">Details</span>' +
      '<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>' +
      '</button>' +
      '<div class="models"><table><thead><tr><th>Model</th><th>Requests</th><th>Failed</th>' +
      '<th>Input</th><th>Output</th><th>Total</th><th>Cost</th><th>Shots</th><th>Avg</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div></div>';
  }).join('');
  host.querySelectorAll('.user-head').forEach(function(btn){
    btn.addEventListener('click', function(e){
      var details = e.target.closest('[data-details]');
      if (details){ openDetail(details.dataset.details); return; }
      var id = btn.dataset.user;
      openUsers[id] = !openUsers[id];
      btn.parentElement.classList.toggle('open', !!openUsers[id]);
    });
  });
}

var promptsExpanded = false;
function renderPrompts(){
  var host = document.getElementById('prompts');
  var q = document.getElementById('search').value.trim().toLowerCase();
  var rows = (REPORT.recentPrompts || []).filter(function(r){
    if (!q) return true;
    return r.userId.toLowerCase().indexOf(q) >= 0 ||
      r.prompt.toLowerCase().indexOf(q) >= 0 ||
      (r.provider + '/' + r.model).toLowerCase().indexOf(q) >= 0;
  });
  if (!rows.length){
    host.innerHTML = '<div class="empty"><div class="big">No prompts yet</div>' +
      'Prompts appear here as soon as someone chats in this period.</div>';
    return;
  }
  var visible = promptsExpanded ? rows : rows.slice(0, 5);
  host.innerHTML = visible.map(function(r){
    var when = new Date(r.ts).toLocaleString('en-IN', {
      day:'numeric', month:'short', hour:'numeric', minute:'2-digit', hour12:true });
    return '<div class="prompt-row"><div class="when"><b>' + esc(r.userId) + '</b>' + esc(when) + '</div>' +
      '<div><div class="text" title="Click to expand">' + esc(r.prompt) + '</div>' +
      '<div class="tags">' + esc(r.provider) + '/' + esc(r.model) +
      ' · ' + compact(r.totalTokens) + ' tokens' +
      (r.retries ? ' · ' + r.retries + ' rate-limit ' + (r.retries > 1 ? 'retries' : 'retry') : '') +
      (r.ok ? '' : ' · <span class="fail">failed</span>') + '</div></div></div>';
  }).join('') + (rows.length > 5
    ? '<div style="text-align:center;padding:16px 0 4px">' +
      '<button class="btn ghost" id="promptsToggle" type="button">' +
      (promptsExpanded ? 'Show less' : 'Show more (' + (rows.length - 5) + ' more)') +
      '</button></div>'
    : '');
  host.querySelectorAll('.prompt-row .text').forEach(function(el){
    el.addEventListener('click', function(){
      el.parentElement.parentElement.classList.toggle('open');
    });
  });
  var toggle = document.getElementById('promptsToggle');
  if (toggle) toggle.addEventListener('click', function(){
    promptsExpanded = !promptsExpanded;
    renderPrompts();
  });
}

function whenText(ts){
  return new Date(ts).toLocaleString('en-IN', {
    day:'numeric', month:'short', hour:'numeric', minute:'2-digit', hour12:true });
}

function openDetail(userId){
  var back = document.getElementById('drawerBack');
  var drawer = document.getElementById('drawer');
  var body = document.getElementById('drawerBody');
  back.classList.add('show');
  drawer.classList.add('show');
  drawer.setAttribute('aria-hidden', 'false');
  body.innerHTML = '<div class="eyebrow">User detail</div><h2>' + esc(userId) +
    ' <em>— loading…</em></h2>';
  fetch('/admin/user?user=' + encodeURIComponent(userId) + '&range=' + RANGE,
        {credentials:'same-origin'})
    .then(function(r){ if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function(d){
      var prompts = d.prompts || [];
      var images = d.images || [];
      var promptHtml = prompts.length ? prompts.map(function(r){
        return '<div class="prompt-row" style="grid-template-columns:118px 1fr">' +
          '<div class="when">' + esc(whenText(r.ts)) + '</div>' +
          '<div><div class="text" title="Click to expand">' + esc(r.prompt) + '</div>' +
          '<div class="tags">' + esc(r.provider) + '/' + esc(r.model) +
          ' · ' + compact(r.totalTokens) + ' tokens' +
          (r.retries ? ' · ' + r.retries + ' rate-limit retries' : '') +
          (r.ok ? '' : ' · <span class="fail">failed</span>') + '</div></div></div>';
      }).join('') : '<p class="hint" style="margin-top:12px">No prompts recorded in this period.</p>';
      var shotsHtml = images.length
        ? '<div class="shots">' + images.map(function(r){
            return '<figure data-shot><img loading="lazy" src="' + r.image + '" alt="Screenshot by ' +
              esc(userId) + '"><figcaption>' + esc(whenText(r.ts)) + '</figcaption></figure>';
          }).join('') + '</div>'
        : '<p class="hint" style="margin-top:12px">No screenshots recorded in this period. ' +
          'Screenshots are stored from now on, as they are sent.</p>';
      body.innerHTML = '<div class="eyebrow">User detail · ' + esc(d.range || '') + '</div>' +
        '<h2>' + esc(userId) + ' <em>— everything sent.</em></h2>' +
        '<h3>Prompts (' + prompts.length + ')</h3>' + promptHtml +
        '<h3>Screenshots (' + images.length + ')</h3>' + shotsHtml;
      body.querySelectorAll('.prompt-row .text').forEach(function(el){
        el.addEventListener('click', function(){
          el.parentElement.parentElement.classList.toggle('open');
        });
      });
      body.querySelectorAll('[data-shot]').forEach(function(fig){
        fig.addEventListener('click', function(){
          var lb = document.getElementById('lightbox');
          lb.querySelector('img').src = fig.querySelector('img').src;
          lb.classList.add('show');
        });
      });
    })
    .catch(function(){
      body.innerHTML = '<div class="eyebrow">User detail</div><h2>' + esc(userId) + '</h2>' +
        '<p class="hint" style="margin-top:14px">Could not load this user. Refresh and try again.</p>';
    });
}

function closeDetail(){
  document.getElementById('drawerBack').classList.remove('show');
  var drawer = document.getElementById('drawer');
  drawer.classList.remove('show');
  drawer.setAttribute('aria-hidden', 'true');
}
document.getElementById('drawerClose').addEventListener('click', closeDetail);
document.getElementById('drawerBack').addEventListener('click', closeDetail);
document.getElementById('lightbox').addEventListener('click', function(){
  this.classList.remove('show');
});
document.addEventListener('keydown', function(e){
  if (e.key === 'Escape'){ closeDetail(); document.getElementById('lightbox').classList.remove('show'); }
});

function adminFetch(path, body){
  return fetch(path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: body ? {'Content-Type':'application/json','x-dhanda-admin':'1'} : {},
    body: body ? JSON.stringify(body) : undefined,
  }).then(function(r){
    return r.json().catch(function(){ return {}; }).then(function(d){
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      return d;
    });
  });
}

function loadAccounts(){
  adminFetch('/admin/users').then(function(d){
    document.getElementById('totalUsers').innerHTML =
      d.total + ' <small>total users</small>';
    var grantsHost = document.getElementById('newGrants');
    if (!grantsHost.children.length){
      grantsHost.innerHTML = d.providers.map(function(p){
        return '<label class="grant' + (p === 'meta' ? ' on' : '') + '">' +
          '<input type="checkbox" value="' + esc(p) + '"' + (p === 'meta' ? ' checked' : '') +
          '>' + esc(p) + '</label>';
      }).join('');
      grantsHost.querySelectorAll('.grant').forEach(function(el){
        el.addEventListener('click', function(){
          setTimeout(function(){
            el.classList.toggle('on', el.querySelector('input').checked);
          }, 0);
        });
      });
    }
    document.getElementById('accounts').innerHTML = d.users.map(function(u){
      var chips = d.providers.map(function(p){
        var on = u.grants.indexOf(p) >= 0;
        return '<label class="grant' + (on ? ' on' : '') + '">' +
          '<input type="checkbox" value="' + esc(p) + '"' + (on ? ' checked' : '') +
          (u.isAdmin ? ' disabled' : '') + '>' + esc(p) + '</label>';
      }).join('');
      return '<div class="acct" data-acct="' + esc(u.id) + '">' +
        '<div class="who"><b>' + esc(u.id) + (u.isAdmin ? ' · admin' : '') + '</b>' +
        '<div class="meta">' + (u.grants.length ? esc(u.grants.join(', ')) : 'no providers') +
        '</div></div>' +
        '<span class="reset"><input type="password" placeholder="New password" autocomplete="new-password">' +
        '<button class="btn ghost" data-do-reset="' + esc(u.id) + '" type="button">Set</button></span>' +
        (u.isAdmin ? '' : '<button class="btn ghost" data-access="' + esc(u.id) + '" type="button">Access</button>') +
        '<button class="btn ghost" data-reset="' + esc(u.id) + '" type="button">Reset password</button>' +
        '</div>' +
        '<div class="acct-access" data-access-row="' + esc(u.id) + '">' +
        '<div class="grants">' + chips + '</div>' +
        (u.isAdmin
          ? '<p class="hint" style="margin-top:10px">The admin can always use every provider.</p>'
          : '<div class="row"><button class="btn ghost" data-save-access="' + esc(u.id) +
            '" type="button">Save access</button>' +
            '<span class="hint">Tick the providers, then save. It applies at once.</span></div>') +
        '</div>';
    }).join('');
    document.querySelectorAll('.acct-access .grant').forEach(function(el){
      el.addEventListener('click', function(){
        setTimeout(function(){
          el.classList.toggle('on', el.querySelector('input').checked);
        }, 0);
      });
    });
    document.querySelectorAll('[data-access]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var row = document.querySelector('[data-access-row="' + btn.dataset.access + '"]');
        if (row) row.classList.toggle('show');
      });
    });
    document.querySelectorAll('[data-save-access]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var row = document.querySelector('[data-access-row="' + btn.dataset.saveAccess + '"]');
        var grants = Array.prototype.map.call(
          row.querySelectorAll('input:checked'), function(el){ return el.value; });
        btn.disabled = true;
        adminFetch('/admin/users/access', {id: btn.dataset.saveAccess, grants: grants})
          .then(function(){
            toast('Access saved for ' + btn.dataset.saveAccess + ': ' +
              (grants.length ? grants.join(', ') : 'no providers') + '.');
            loadAccounts();
          })
          .catch(function(e){ toast(e.message); btn.disabled = false; });
      });
    });
    document.querySelectorAll('[data-reset]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var row = btn.closest('.acct');
        row.classList.toggle('resetting');
        var input = row.querySelector('.reset input');
        if (row.classList.contains('resetting')) input.focus();
      });
    });
    document.querySelectorAll('[data-do-reset]').forEach(function(btn){
      btn.addEventListener('click', function(){
        var input = btn.closest('.acct').querySelector('.reset input');
        btn.disabled = true;
        adminFetch('/admin/users/reset', {id: btn.dataset.doReset, password: input.value})
          .then(function(){
            toast('Password reset for ' + btn.dataset.doReset + '. They can log in with the new one.');
            loadAccounts();
          })
          .catch(function(e){ toast(e.message); btn.disabled = false; });
      });
    });
  }).catch(function(){
    document.getElementById('accounts').innerHTML =
      '<p class="hint">Could not load accounts. Refresh and try again.</p>';
  });
}
document.getElementById('addUser').addEventListener('click', function(){
  var btn = this;
  var id = document.getElementById('newId').value.trim();
  var password = document.getElementById('newPw').value;
  var grants = Array.prototype.map.call(
    document.querySelectorAll('#newGrants input:checked'),
    function(el){ return el.value; });
  btn.disabled = true;
  adminFetch('/admin/users', {id: id, password: password, grants: grants})
    .then(function(){
      toast('User "' + id + '" created with ' + (grants.length || 'no') + ' provider' +
        (grants.length === 1 ? '' : 's') + '.');
      document.getElementById('newId').value = '';
      document.getElementById('newPw').value = '';
      loadAccounts();
    })
    .catch(function(e){ toast(e.message); })
    .finally(function(){ btn.disabled = false; });
});
loadAccounts();

var strictTextCache = '';
function paintModes(mode){
  document.querySelectorAll('#instructionModes .mode').forEach(function(el){
    var on = el.dataset.mode === mode;
    el.classList.toggle('on', on);
    el.querySelector('input').checked = on;
  });
  document.getElementById('instructionText').disabled = mode === 'off';
}
function loadInstructions(){
  adminFetch('/admin/instructions').then(function(d){
    strictTextCache = d.strictText || '';
    document.getElementById('instructionText').value = d.text || '';
    paintModes(d.mode || 'strict');
    document.getElementById('instructionState').textContent =
      'Now active: ' + (d.mode === 'off' ? 'no instructions'
        : d.mode === 'custom' ? 'your instruction' : 'strict rules') + '.';
  }).catch(function(){});
}
document.querySelectorAll('#instructionModes .mode').forEach(function(el){
  el.addEventListener('click', function(){ paintModes(el.dataset.mode); });
});
document.getElementById('resetInstructions').addEventListener('click', function(){
  document.getElementById('instructionText').value = strictTextCache;
  paintModes('custom');
});
document.getElementById('saveInstructions').addEventListener('click', function(){
  var btn = this;
  var mode = document.querySelector('#instructionModes .mode.on').dataset.mode;
  var text = document.getElementById('instructionText').value;
  btn.disabled = true;
  adminFetch('/admin/instructions', {mode: mode, text: text})
    .then(function(){
      toast(mode === 'off' ? 'Instructions are OFF. The model now answers raw.'
        : mode === 'custom' ? 'Your instruction is live for every user.'
        : 'Strict rules are live for every user.');
      loadInstructions();
    })
    .catch(function(e){ toast(e.message); })
    .finally(function(){ btn.disabled = false; });
});
loadInstructions();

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
  renderPrompts();
}

document.getElementById('metricSwitch').addEventListener('click', function(e){
  var btn = e.target.closest('button[data-metric]');
  if (!btn) return;
  metric = btn.dataset.metric;
  this.querySelectorAll('button').forEach(function(b){ b.classList.toggle('on', b === btn); });
  renderBars();
});
document.getElementById('search').addEventListener('input', function(){ renderUsers(); renderPrompts(); });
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
