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

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmt(n) {
  return Number(n || 0).toLocaleString('en-IN');
}

function fmtCost(row) {
  const base = '$' + row.costUsd.toFixed(4);
  return row.unpricedRequests ? `${base} (+${row.unpricedRequests} bina price)` : base;
}

function rowHtml(label, row, bold) {
  const avg = row.requests ? Math.round(row.latencyMs / row.requests) : 0;
  const tag = bold ? 'strong' : 'span';
  return `<tr><td><${tag}>${esc(label)}</${tag}></td><td>${fmt(row.requests)}</td>`
    + `<td>${fmt(row.failed)}</td><td>${fmt(row.inputTokens)}</td><td>${fmt(row.outputTokens)}</td>`
    + `<td>${fmt(row.totalTokens)}${row.estimatedRequests ? ` <small>(${row.estimatedRequests} est.)</small>` : ''}</td>`
    + `<td>${esc(fmtCost(row))}</td><td>${fmt(row.images)}</td><td>${fmt(avg)} ms</td></tr>`;
}

export function renderUsageHtml(report, rangeLabel) {
  const head = '<tr><th>User / Model</th><th>Requests</th><th>Fail</th><th>Input tokens</th>'
    + '<th>Output tokens</th><th>Total tokens</th><th>Cost (est.)</th><th>Screenshots</th><th>Avg time</th></tr>';
  let body = '';
  for (const user of report.users) {
    body += rowHtml(user.userId, user, true);
    for (const m of user.models) body += rowHtml(`— ${m.provider}/${m.model}`, m, false);
  }
  if (!report.users.length) body = '<tr><td colspan="9">Is period me koi request record nahi hui.</td></tr>';
  return `<!doctype html><html lang="hi"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>Dhanda usage</title><style>`
    + `body{font-family:system-ui,sans-serif;margin:24px;background:#111;color:#eee}`
    + `table{border-collapse:collapse;width:100%}th,td{border:1px solid #333;padding:8px;text-align:right}`
    + `th:first-child,td:first-child{text-align:left}a{color:#7cc4ff}small{color:#999}`
    + `</style></head><body><h1>Dhanda usage — ${esc(rangeLabel)}</h1>`
    + `<p><a href="?range=today">Aaj</a> · <a href="?range=7d">7 din</a> · `
    + `<a href="?range=30d">30 din</a> · <a href="?range=all">Sab</a> · `
    + `<a href="?range=all&amp;format=json">JSON</a></p>`
    + `<table>${head}${body}${rowHtml('TOTAL', report.totals, true)}</table>`
    + `<p><small>Cost estimate hai — asli billing provider dashboard se alag ho sakti hai. `
    + `Jis model ki price DHANDA_MODEL_PRICES me set nahi, uski cost nahi judti. `
    + `Tracking lagne se pehle ka usage isme nahi hai.</small></p></body></html>`;
}
