// Providers + key rotation.
// Keys SIRF env vars se aati hain — kabhi code me real key mat likhna.
//
// Sab providers OpenAI-compatible chat/completions format bolte hain, isliye
// naya provider jodna = sirf ek entry: id + base URL + env key var + default models.
// Koi provider ki keys nahi hain to wo skip hota hai — khali provider kabhi
// auto mode ko nahi rokta, aur uski galti agle provider par nahi aati.

import { parseUsage } from './usage.js';

function splitList(v) {
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

function joinChatUrl(base) {
  const b = String(base || '').replace(/\/+$/, '');
  if (b.endsWith('/chat/completions')) return b;
  return b + '/chat/completions';
}

// keys = SHARED pool (granted users use kar sakte hain).
// adminKeys = ADMIN-ONLY pool (<PROVIDER>_KEYS_ADMIN) — sirf admin ki
// request me use hota hai, granted user ko ye key kabhi upstream nahi jati.
// Admin pool na ho to admin bhi shared pool use karta hai (purana setup waisa hi chalta hai).
// perUserKeys = HAR PERSON KI ALAG KEY — admin Azure me set karta hai:
//   <PROVIDER>_KEYS_<USERID>  (jaise GEMINI_KEYS_ABHISHEK, OPENROUTER_KEYS_ADARSH)
// User ki apni key ho to uski request SIRF usi key se jati hai — shared pool
// ki key uske liye kabhi use nahi hoti, aur uski key kisi aur ke liye kabhi
// use nahi hoti. Apni key na ho to shared pool use hota hai (purana setup).
// Keys kabhi log nahi hoti — sirf counts dikhte hain, values kabhi nahi.
export function normalizeUserId(userId) {
  return String(userId || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function buildPerUserKeys(env, envPrefix) {
  const out = {};
  const prefix = `${envPrefix}_`;
  for (const [name, value] of Object.entries(env || {})) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (!suffix || suffix === 'ADMIN') continue; // ADMIN pool alag hai, ye per-user nahi
    if (!/^[A-Z0-9_]+$/.test(suffix)) continue;
    const list = splitList(value);
    if (list.length) out[suffix] = list;
  }
  return out;
}

// Is request ke liye keys chunno — priority:
//   1. user ki apni key (ho to SIRF wahi, shared/admin kabhi nahi)
//   2. admin ho to admin pool + shared pool
//   3. shared pool
// Return { keys, counterKey } — counterKey sirf rotation counter ke liye hai,
// taaki apni-key, admin-pool aur shared-pool ki rotation ek-dusre se na takraye.
export function keysFor(provider, userId, isAdmin) {
  const own = provider.perUserKeys?.[normalizeUserId(userId)] || [];
  if (own.length) return { keys: own, counterKey: 'ownKeyIndex' };
  if (isAdmin && provider.adminKeys.length) return { keys: [...provider.adminKeys, ...provider.keys], counterKey: 'adminKeyIndex' };
  return { keys: provider.keys, counterKey: 'keyIndex' };
}

function addProvider(providers, id, keys, baseUrl, defaultModels, modelsEnv, adminKeysEnv, env, envPrefix) {
  const list = splitList(keys);
  const adminKeys = splitList(adminKeysEnv);
  const perUserKeys = buildPerUserKeys(env, envPrefix);
  // Shared key na ho, sirf per-user key ho, tab bhi provider chalega —
  // warna "sirf apni key" wala setup provider ko hi gayab kar dega.
  if ((!list.length && !adminKeys.length && !Object.keys(perUserKeys).length) || !baseUrl) return;
  providers.push({
    id,
    baseUrl: joinChatUrl(baseUrl),
    keys: list,
    adminKeys,
    perUserKeys,
    models: splitList(modelsEnv).length ? splitList(modelsEnv) : defaultModels,
    keyIndex: 0,
    adminKeyIndex: 0,
    ownKeyIndex: 0,
  });
}

// ---- Vision ----
// Screenshot wale message sirf vision-capable model ko jane chahiye —
// text-only model ko image bhejne par 400 aata hai aur auto rotation
// bekaar me har model try karti hai. List env se override hoti hai:
//   DHANDA_VISION_MODELS=gemini/gemini-3.8-flash,openrouter/google/gemma-4-31b-it:free
// Default: Gemini 3 Flash (multimodal) aur OpenRouter Gemma 4 (multimodal).
// Koi vision model configure na ho to chat() saaf error deta hai,
// chupchaap text-only model par switch nahi karta.
export const DEFAULT_VISION_MODELS = [
  'gemini/gemini-3.8-flash',
  'openrouter/google/gemma-4-31b-it:free',
  'meta/muse-spark-1.3',
  'meta/muse-spark-1.2',
  'meta/muse-spark-1.1',
  'meta/muse-wonder-1.0',
  'meta/muse-ember-1.1',
  'meta/muse-ember-1.0',
];

export function getVisionModels(env = process.env) {
  const fromEnv = splitList(env.DHANDA_VISION_MODELS);
  return fromEnv.length ? fromEnv : [...DEFAULT_VISION_MODELS];
}

export function messageHasImage(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((msg) => Array.isArray(msg.content)
    && msg.content.some((part) => part && part.type === 'image_url'));
}

function isVisionError(message) {
  return /image|vision|multimodal|does not support|unsupported/i.test(String(message || ''));
}

// Env se provider registry banao. Jo provider ki keys nahi hain, wo skip hota hai.
export function buildProviders(env = process.env) {
  const providers = [];

  // ---- Pehle se the (order + defaults UNCHANGED) ----
  addProvider(providers, 'groq', env.GROQ_KEYS,
    'https://api.groq.com/openai/v1',
    // 2026-12-23 QA: llama-3.3-70b-versatile aur llama-3.1-8b-instant
    // free key par "model does not exist" dete hain — list me rakhne se
    // user unhe chun ke seedha 500 khata tha, isliye hata diye.
    ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'], env.GROQ_MODELS, env.GROQ_KEYS_ADMIN, env, 'GROQ_KEYS');

  addProvider(providers, 'gemini', env.GEMINI_KEYS,
    'https://generativelanguage.googleapis.com/v1beta/openai',
    // 2026-10-29: gemini-2.5-flash AUR gemini-2.5-pro dono naye users ke liye
    // band hain (provider error: "no longer available to new users") — isliye
    // defaults sirf Gemini 3 generation hain, 2.5 line poori hata di gayi hai.
    ['gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], env.GEMINI_MODELS, env.GEMINI_KEYS_ADMIN, env, 'GEMINI_KEYS');

  // Meta (Meta Model API) — provider ka naam 'meta' hai, 'muse' nahi.
  // Verified default base URL: https://api.meta.ai/v1 (OpenAI-compatible).
  // Purana Llama API (api.llama.com) retired hai, isliye default yahi hai.
  // Kisi gateway ka URL ho to META_BASE_URL se override karo.
  addProvider(providers, 'meta', env.META_KEYS || env.MODEL_API_KEY,
    String(env.META_BASE_URL || '').trim() || 'https://api.meta.ai/v1',
    ['muse-spark-1.3', 'muse-ember-1.1', 'muse-spark-1.2', 'muse-spark-1.1', 'muse-wonder-1.0', 'muse-ember-1.0'], env.META_MODELS, env.META_KEYS_ADMIN, env, 'META_KEYS');

  // ---- Free-tier providers (2026-10-29 ko check kiye hue) ----
  // Har ek ka default model sirf starting point hai — free model lists
  // rotate hoti rehti hain, isliye <PROVIDER>_MODELS env se kabhi bhi
  // override kar sakte ho, bina code chhede.

  // OpenRouter — :free wale models $0 hote hain; bina credits ke 50 req/day,
  // $10 credits ke baad 1000 req/day. List har mahine badalti hai.
  addProvider(providers, 'openrouter', env.OPENROUTER_KEYS,
    'https://openrouter.ai/api/v1',
    ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3-super-120b-a12b:free', 'poolside/laguna-s-2.1:free'],
    env.OPENROUTER_MODELS, env.OPENROUTER_KEYS_ADMIN, env, 'OPENROUTER_KEYS');

  // Mistral — La Plateforme free Experiment tier, bina card (phone verify
  // chahiye). Limits account ke Limits page par dikhte hain.
  addProvider(providers, 'mistral', env.MISTRAL_KEYS,
    'https://api.mistral.ai/v1',
    ['mistral-small-4', 'codestral'], env.MISTRAL_MODELS, env.MISTRAL_KEYS_ADMIN, env, 'MISTRAL_KEYS');

  // SambaNova — free tier tab jab account par koi payment method linked na ho;
  // per model 20 req/day, 200K tokens/day. Sirf kabhi-kabhi wale kaam ke liye.
  addProvider(providers, 'sambanova', env.SAMBANOVA_KEYS,
    'https://api.sambanova.ai/v1',
    ['Meta-Llama-3.3-70B-Instruct', 'gpt-oss-120b'], env.SAMBANOVA_MODELS, env.SAMBANOVA_KEYS_ADMIN, env, 'SAMBANOVA_KEYS');

  // Cohere — trial key: 1000 calls/month, chat 20 req/min. Sirf evaluation /
  // non-commercial use; production ke liye paid key chahiye.
  addProvider(providers, 'cohere', env.COHERE_KEYS,
    'https://api.cohere.com/compatibility/v1',
    ['command-a-plus-05-2026', 'command-a-03-2025'], env.COHERE_MODELS, env.COHERE_KEYS_ADMIN, env, 'COHERE_KEYS');

  // NVIDIA NIM — Developer Program members ko prototyping ke liye free access;
  // production ke liye NVIDIA AI Enterprise license chahiye.
  addProvider(providers, 'nvidia', env.NVIDIA_KEYS,
    'https://integrate.api.nvidia.com/v1',
    ['nvidia/nemotron-3-super-120b-a12b', 'google/gemma-4-31b-it'], env.NVIDIA_MODELS, env.NVIDIA_KEYS_ADMIN, env, 'NVIDIA_KEYS');

  // Cerebras — CAUTION: free tier par sources ek-dusre se alag kehte hain
  // (koi kehta hai 1M tokens/day bina card, koi kehta hai permanent free
  // tier nahi). Isliye is par bharosa mat karo; key ho to try hoga, na ho
  // to skip — koi nuksaan nahi.
  addProvider(providers, 'cerebras', env.CEREBRAS_KEYS,
    'https://api.cerebras.ai/v1',
    ['gpt-oss-120b', 'glm-4.7'], env.CEREBRAS_MODELS, env.CEREBRAS_KEYS_ADMIN, env, 'CEREBRAS_KEYS');

  // Cloudflare Workers AI — 10,000 Neurons/day free. URL me account ID
  // chahiye, isliye CLOUDFLARE_ACCOUNT_ID bhi dena padega.
  const cfAccount = String(env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  if (cfAccount) {
    addProvider(providers, 'cloudflare', env.CLOUDFLARE_KEYS,
      `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/v1`,
      ['@cf/meta/llama-3.1-8b-instruct'], env.CLOUDFLARE_MODELS, env.CLOUDFLARE_KEYS_ADMIN, env, 'CLOUDFLARE_KEYS');
  }

  // Z.ai (Zhipu) — GLM Flash models permanently free bataye jate hain.
  addProvider(providers, 'zai', env.ZAI_KEYS,
    'https://open.bigmodel.cn/api/paas/v4',
    ['glm-4-flash', 'glm-4.7-flash'], env.ZAI_MODELS, env.ZAI_KEYS_ADMIN, env, 'ZAI_KEYS');

  // DeepSeek — standing free tier NAHI, sirf signup par trial tokens
  // (5M tokens, 30 din). Isliye last me rakha hai; trial khatam hone par
  // ye provider khud fail hoke skip ho jayega.
  addProvider(providers, 'deepseek', env.DEEPSEEK_KEYS,
    'https://api.deepseek.com',
    ['deepseek-chat'], env.DEEPSEEK_MODELS, env.DEEPSEEK_KEYS_ADMIN, env, 'DEEPSEEK_KEYS');

  // ---- Generic slot: koi bhi aur OpenAI-compatible website ----
  // Duniya ki har website ka naam code me likhna possible nahi — nayi sites
  // roz aati hain aur free tiers badalte rehte hain. Isliye ye slot hai:
  // kisi bhi site ka base URL + key + model env me daalo, code change zero.
  // Example: CUSTOM_BASE_URL=https://kisi-site.com/v1
  //          CUSTOM_KEYS=tumhari-key  CUSTOM_MODELS=model-ka-naam
  addProvider(providers,
    String(env.CUSTOM_NAME || '').trim() || 'custom',
    env.CUSTOM_KEYS, env.CUSTOM_BASE_URL,
    [], env.CUSTOM_MODELS, env.CUSTOM_KEYS_ADMIN, env, 'CUSTOM_KEYS');

  // Auto/default order: Meta pehle (user ka order), phir groq, gemini,
  // phir baaki free providers, custom sabse last (fallback).
  const order = {
    meta: 0, groq: 1, gemini: 2, openrouter: 3, mistral: 4, sambanova: 5,
    cohere: 6, nvidia: 7, cerebras: 8, cloudflare: 9, zai: 10, deepseek: 11,
    custom: 12,
  };
  providers.sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9));
  return providers;
}

// allowedIds null = koi restriction nahi (admin, ya admin hi configure nahi hai).
// allowedIds [] = is user ko koi provider nahi mila.
export function filterProviders(providers, allowedIds) {
  if (allowedIds === null || allowedIds === undefined) return providers;
  return providers.filter(p => allowedIds.includes(p.id));
}

export function listModels(providers, allowedIds = null, metaModels) {
  return filterProviders(providers, allowedIds).map(p => ({
    provider: p.id,
    models: p.id === 'meta' ? metaModels ?? p.models : p.models,
  }));
}

const metaCatalogs = new WeakMap();

function refreshMetaCatalog(provider, key, entries) {
  const entry = entries.get(key) ?? { ids: [], expires: 0, pending: null };
  entries.set(key, entry);
  if (entry.pending || entry.expires > Date.now()) return entry.pending;
  entry.pending = (async () => {
    try {
      const response = await fetch(provider.baseUrl.replace(/\/chat\/completions$/, '/models'), {
        headers: { Authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(2_500),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Meta catalog unavailable');
      const data = await response.json();
      if (!Array.isArray(data.data)) throw new Error('Meta catalog invalid');
      const ids = data.data.map(model => model?.id).filter(id => typeof id === 'string' && /^[\w./:+-]{1,160}$/.test(id));
      if (ids.length) entry.ids = ids;
      entry.expires = Date.now() + (ids.length ? 300_000 : 30_000);
    } catch {
      entry.expires = Date.now() + 30_000;
    }
  })().finally(() => { entry.pending = null; });
  return entry.pending;
}

export async function getMetaModels(providers, access, { wait = false, requestedModel } = {}) {
  const meta = filterProviders(providers, access?.allowedIds).find(provider => provider.id === 'meta');
  if (!meta) return undefined;
  const { keys } = keysFor(meta, access?.userId, access?.isAdmin);
  if (!keys.length) return [];
  let entries = metaCatalogs.get(meta);
  if (!entries) {
    entries = new Map();
    metaCatalogs.set(meta, entries);
  }
  const pending = keys.map(key => refreshMetaCatalog(meta, key, entries));
  const collect = () => {
    const live = [...new Set(keys.flatMap(key => entries.get(key).ids))];
    if (!live.length) return meta.models;
    return [...meta.models.filter(model => live.includes(model)), ...live.filter(model => !meta.models.includes(model))];
  };
  if (wait || (requestedModel && !collect().includes(requestedModel))) await Promise.all(pending);
  return collect();
}

// Ek provider ke andar key rotation: 429 (rate limit) / 401 (bad key) / 5xx par agli key.
// keys = is request ke liye allowed key list (apni key / admin+shared / shared).
// Har list ka rotation counter alag hai, taaki ek list ki rotation dusri se na takraye.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callWithRotation(provider, model, messages, tools, keys = null, counterKey = 'keyIndex') {
  const useKeys = keys && keys.length ? keys : provider.keys;
  const errors = [];
  for (let i = 0; i < useKeys.length; i++) {
    const idx = ((provider[counterKey] || 0) + i) % useKeys.length;
    const key = useKeys[idx];
    // Ek hi key ho (jaise Meta) aur 429 aaye to request fail mat karo —
    // rate limit thodi der me khud theek ho jata hai. Ruk kar wahi key
    // dobara try karo: pehle ~4s, phir ~10s. Provider Retry-After bheje
    // to utna ruko (zyada se zyada 20s, taaki CLI timeout na mare).
    for (let attempt = 0; ; attempt++) {
    try {
      const request = { model, messages };
      if (tools?.length) Object.assign(request, { tools, tool_choice: 'auto' });
      if (provider.id === 'meta' && /^(muse-spark-1\.3|muse-wonder-1\.0|muse-ember-1\.[01])$/.test(model)) {
        request.reasoning_effort = 'low';
      }
      const res = await fetch(provider.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(35_000),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.choices && data.choices[0]) {
        provider[counterKey] = (idx + 1) % useKeys.length; // agli baar agli key se shuru
        return { message: data.choices[0].message, usage: parseUsage(data), retries: attempt };
      }
      const status = res.status;
      if (status === 429 && useKeys.length === 1 && attempt < 2) {
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        const base = Number(process.env.DHANDA_429_WAIT_MS) || (attempt === 0 ? 4000 : 10000);
        const waitMs = Math.min(20000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : base);
        console.log(`${provider.id} 429 — ${Math.round(waitMs / 1000)}s ruk kar dobara try (attempt ${attempt + 2}/3)`);
        await sleep(waitMs);
        continue;
      }
      // Gemini error array me bhejta hai: [{ error: {...} }] — dono shape sambhalo.
      const errObj = Array.isArray(data) ? data[0]?.error : data.error;
      const msg = (errObj && (errObj.message || errObj.code)) || `HTTP ${status}`;
      errors.push(`${provider.id} key#${idx + 1}: ${msg}`);
      // Key ki problem (dead/invalid key) par bhi agli key — warna ek kharab key poora provider maar degi.
      const keyProblem = /api key|invalid key|unauthenticated|permission/i.test(msg);
      if (status === 429 || status === 401 || status >= 500 || keyProblem) break; // agli key try karo
      throw new Error(`${provider.id}: ${msg}`); // baaki 400 jaisi galti — key badalne se nahi sudhregi
    } catch (e) {
      if (e.message.startsWith(provider.id + ':')) throw e;
      errors.push(`${provider.id}: ${e.message}`); // network error — agli key try karo
      break;
    }
    }
  }
  throw new Error(`Sab keys fail (${provider.id}): ` + errors.join(' | '));
}

// Model resolve karo: 'auto' ya specific naam.
// access = { allowedIds, isAdmin, userId } — server se aata hai, CLI par kabhi bharosa nahi.
// userId se hi apni key chunti hai — userId ke bina shared pool use hota hai.
// allowedIds null = koi restriction nahi. allowedIds [] = koi provider nahi.
// Auto = allowed providers ka HAR model order me try karo (provider order pehle,
// phir us provider ki model list ka order), wahi messages (query + context)
// har attempt ko bhejo, pehla success jeetta hai.
// Specific = sirf wahi model, silently dusra provider/model kabhi nahi —
// provider filter bhi specific choice par ignore hota hai, par ACCESS kabhi
// ignore nahi hota: non-granted provider ka model naam jaan ke bhi nahi chalega.
export async function chat(providers, requestedModel, messages, tools, providerFilter = null, access = null, modelProvider = null) {
  if (!providers.length) {
    throw new Error('Koi provider configure nahi hai. Server par koi ek KEYS env set karo: META_KEYS / GROQ_KEYS / GEMINI_KEYS / OPENROUTER_KEYS / MISTRAL_KEYS / SAMBANOVA_KEYS / COHERE_KEYS / NVIDIA_KEYS / CEREBRAS_KEYS / CLOUDFLARE_KEYS / ZAI_KEYS / DEEPSEEK_KEYS / CUSTOM_KEYS.');
  }
  const allowedIds = access ? access.allowedIds : null;
  const isAdmin = access ? !!access.isAdmin : false;
  const userId = access ? access.userId : null;
  const allowed = filterProviders(providers, allowedIds);
  // Access denial = 403, server crash (500) nahi — server is status ko use karta hai.
  const accessErr = (msg) => {
    const e = new Error(msg);
    e.status = 403;
    return e;
  };
  if (allowedIds !== null && allowedIds !== undefined && !allowed.length) {
    throw accessErr('Tumhe koi provider access nahi mila hai — admin se contact karo.');
  }
  const isAuto = !requestedModel || requestedModel === 'auto';
  const targetProvider = isAuto ? providerFilter : modelProvider;
  const eligible = targetProvider ? allowed.filter(p => p.id === targetProvider) : allowed;
  const modelsFor = provider => provider.id === 'meta' ? access?.metaModels ?? provider.models : provider.models;
  const metaChatModel = model => !/^(?:muse-image|muse-voice|sam[-_0-9]|segment-anything)/i.test(model);
  if (targetProvider && !eligible.length) {
    if (providers.some(p => p.id === targetProvider)) {
      throw accessErr(`Provider "${targetProvider}" ka access tumhe nahi mila hai — admin se contact karo.`);
    }
    const error = new Error(`Provider "${targetProvider}" configure nahi hai.`);
    error.status = 400;
    throw error;
  }
  // Is request ke liye keys: apni key ho to SIRF wahi, admin ho to admin+shared,
  // baaki shared only. Admin key kabhi non-admin request me upstream nahi jati.
  // Apni key kabhi kisi aur user ki request me upstream nahi jati.
  const pickKeys = (p) => keysFor(p, userId, isAdmin);

  // ---- Vision routing: image ho to sirf vision models try karo. ----
  // Text-only flow yahan se bilkul nahi badalta — neeche ka purana
  // auto/specific logic sirf tab chalta hai jab koi image na ho.
  if (messageHasImage(messages)) {
    const visionNames = getVisionModels();
    const candidates = [];
    for (const entry of visionNames) {
      const [providerId, ...modelParts] = entry.split('/');
      const modelName = modelParts.join('/');
      const provider = eligible.find((p) => p.id === providerId);
      if (provider && modelsFor(provider).includes(modelName)) candidates.push({ provider, model: modelName });
    }
    if (!candidates.length) {
      const e = new Error(targetProvider
        ? `Provider "${targetProvider}" ke liye koi available vision model configure nahi hai — /provider auto ya vision provider chuno.`
        : 'Is screenshot ke liye koi vision model configure nahi hai — server par DHANDA_VISION_MODELS env var set karo.');
      e.status = 400;
      throw e;
    }
    if (!isAuto) {
      const picked = candidates.find((c) => c.model === requestedModel);
      if (!picked) {
        const e = new Error(`Model "${requestedModel}" image nahi dekh sakta — vision model chuno (jaise ${candidates[0].model}) ya /model auto karo.`);
        e.status = 400;
        throw e;
      }
      const { message: msg, usage, retries } = await callWithRotation(picked.provider, picked.model, messages, tools, pickKeys(picked.provider).keys, pickKeys(picked.provider).counterKey);
      return { provider: picked.provider.id, model: picked.model, message: msg, usage, retries };
    }
    const errors = [];
    for (const { provider, model } of candidates) {
      try {
        const { message: msg, usage, retries } = await callWithRotation(provider, model, messages, tools, pickKeys(provider).keys, pickKeys(provider).counterKey);
        return { provider: provider.id, model, message: msg, usage, retries };
      } catch (e) { errors.push(`${provider.id}/${model}: ${e.message}`); }
    }
    // Vision model ne image reject ki ho to bhi baaki vision models try
    // hue — sab fail hon to saaf error, text-only par silent switch nahi.
    const visionHint = errors.some((err) => isVisionError(err))
      ? ' (koi vision model image accept nahi kar raha — image bahut badi ho sakti hai ya model vision support nahi karta)'
      : '';
    throw new Error('Vision models sab fail.' + visionHint + ' ' + errors.join(' || '));
  }

  if (isAuto) {
    const errors = [];
    for (const p of eligible) {
      for (const model of modelsFor(p)) {
        if (p.id === 'meta' && (!metaChatModel(model) || model.endsWith('-contributor'))) continue;
        try {
          const { message: msg, usage, retries } = await callWithRotation(p, model, messages, tools, pickKeys(p).keys, pickKeys(p).counterKey);
          return { provider: p.id, model, message: msg, usage, retries };
        } catch (e) { errors.push(`${p.id}/${model}: ${e.message}`); }
      }
    }
    throw new Error('Auto mode: sab providers fail. ' + errors.join(' || '));
  }

  const p = eligible.find(x => modelsFor(x).includes(requestedModel));
  if (!p) {
    if (!targetProvider && providers.some(x => x.models.includes(requestedModel))) {
      throw accessErr(`Model "${requestedModel}" ka access tumhe nahi mila hai — admin se contact karo.`);
    }
    const all = eligible.flatMap(x => x.models).join(', ');
    throw new Error(`Model "${requestedModel}" nahi mila. Available: ${all || 'koi nahi'}`);
  }
  if (p.id === 'meta' && !metaChatModel(requestedModel)) {
    const error = new Error('Yeh Meta model coding chat ke liye nahi hai. /model se Muse Spark ya Muse Wonder chuno.');
    error.status = 400;
    throw error;
  }
  const { message: msg, usage, retries } = await callWithRotation(p, requestedModel, messages, tools, pickKeys(p).keys, pickKeys(p).counterKey);
  return { provider: p.id, model: requestedModel, message: msg, usage, retries };
}
