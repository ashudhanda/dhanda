// Providers + key rotation.
// Keys SIRF env vars se aati hain — kabhi code me real key mat likhna.
//
// Sab providers OpenAI-compatible chat/completions format bolte hain, isliye
// naya provider jodna = sirf ek entry: id + base URL + env key var + default models.
// Koi provider ki keys nahi hain to wo skip hota hai — khali provider kabhi
// auto mode ko nahi rokta, aur uski galti agle provider par nahi aati.

function splitList(v) {
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

function joinChatUrl(base) {
  const b = String(base || '').replace(/\/+$/, '');
  if (b.endsWith('/chat/completions')) return b;
  return b + '/chat/completions';
}

function addProvider(providers, id, keys, baseUrl, defaultModels, modelsEnv) {
  const list = splitList(keys);
  if (!list.length || !baseUrl) return;
  providers.push({
    id,
    baseUrl: joinChatUrl(baseUrl),
    keys: list,
    models: splitList(modelsEnv).length ? splitList(modelsEnv) : defaultModels,
    keyIndex: 0,
  });
}

// Env se provider registry banao. Jo provider ki keys nahi hain, wo skip hota hai.
export function buildProviders(env = process.env) {
  const providers = [];

  // ---- Pehle se the (order + defaults UNCHANGED) ----
  addProvider(providers, 'groq', env.GROQ_KEYS,
    'https://api.groq.com/openai/v1',
    ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'], env.GROQ_MODELS);

  addProvider(providers, 'gemini', env.GEMINI_KEYS,
    'https://generativelanguage.googleapis.com/v1beta/openai',
    ['gemini-2.5-flash', 'gemini-2.5-pro'], env.GEMINI_MODELS);

  // Meta (Meta Model API) — provider ka naam 'meta' hai, 'muse' nahi.
  // Verified default base URL: https://api.meta.ai/v1 (OpenAI-compatible).
  // Purana Llama API (api.llama.com) retired hai, isliye default yahi hai.
  // Kisi gateway ka URL ho to META_BASE_URL se override karo.
  addProvider(providers, 'meta', env.META_KEYS,
    String(env.META_BASE_URL || '').trim() || 'https://api.meta.ai/v1',
    ['muse-spark-1.3', 'muse-spark-1.2', 'muse-spark-1.1', 'muse-wonder-1.0'], env.META_MODELS);

  // ---- Free-tier providers (2026-10-29 ko check kiye hue) ----
  // Har ek ka default model sirf starting point hai — free model lists
  // rotate hoti rehti hain, isliye <PROVIDER>_MODELS env se kabhi bhi
  // override kar sakte ho, bina code chhede.

  // OpenRouter — :free wale models $0 hote hain; bina credits ke 50 req/day,
  // $10 credits ke baad 1000 req/day. List har mahine badalti hai.
  addProvider(providers, 'openrouter', env.OPENROUTER_KEYS,
    'https://openrouter.ai/api/v1',
    ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3-super-120b-a12b:free', 'poolside/laguna-s-2.1:free'],
    env.OPENROUTER_MODELS);

  // Mistral — La Plateforme free Experiment tier, bina card (phone verify
  // chahiye). Limits account ke Limits page par dikhte hain.
  addProvider(providers, 'mistral', env.MISTRAL_KEYS,
    'https://api.mistral.ai/v1',
    ['mistral-small-4', 'codestral'], env.MISTRAL_MODELS);

  // SambaNova — free tier tab jab account par koi payment method linked na ho;
  // per model 20 req/day, 200K tokens/day. Sirf kabhi-kabhi wale kaam ke liye.
  addProvider(providers, 'sambanova', env.SAMBANOVA_KEYS,
    'https://api.sambanova.ai/v1',
    ['Meta-Llama-3.3-70B-Instruct', 'gpt-oss-120b'], env.SAMBANOVA_MODELS);

  // Cohere — trial key: 1000 calls/month, chat 20 req/min. Sirf evaluation /
  // non-commercial use; production ke liye paid key chahiye.
  addProvider(providers, 'cohere', env.COHERE_KEYS,
    'https://api.cohere.com/compatibility/v1',
    ['command-a-plus-05-2026', 'command-a-03-2025'], env.COHERE_MODELS);

  // NVIDIA NIM — Developer Program members ko prototyping ke liye free access;
  // production ke liye NVIDIA AI Enterprise license chahiye.
  addProvider(providers, 'nvidia', env.NVIDIA_KEYS,
    'https://integrate.api.nvidia.com/v1',
    ['nvidia/nemotron-3-super-120b-a12b', 'google/gemma-4-31b-it'], env.NVIDIA_MODELS);

  // Cerebras — CAUTION: free tier par sources ek-dusre se alag kehte hain
  // (koi kehta hai 1M tokens/day bina card, koi kehta hai permanent free
  // tier nahi). Isliye is par bharosa mat karo; key ho to try hoga, na ho
  // to skip — koi nuksaan nahi.
  addProvider(providers, 'cerebras', env.CEREBRAS_KEYS,
    'https://api.cerebras.ai/v1',
    ['gpt-oss-120b', 'glm-4.7'], env.CEREBRAS_MODELS);

  // Cloudflare Workers AI — 10,000 Neurons/day free. URL me account ID
  // chahiye, isliye CLOUDFLARE_ACCOUNT_ID bhi dena padega.
  const cfAccount = String(env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  if (cfAccount) {
    addProvider(providers, 'cloudflare', env.CLOUDFLARE_KEYS,
      `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/v1`,
      ['@cf/meta/llama-3.1-8b-instruct'], env.CLOUDFLARE_MODELS);
  }

  // Z.ai (Zhipu) — GLM Flash models permanently free bataye jate hain.
  addProvider(providers, 'zai', env.ZAI_KEYS,
    'https://open.bigmodel.cn/api/paas/v4',
    ['glm-4-flash', 'glm-4.7-flash'], env.ZAI_MODELS);

  // DeepSeek — standing free tier NAHI, sirf signup par trial tokens
  // (5M tokens, 30 din). Isliye last me rakha hai; trial khatam hone par
  // ye provider khud fail hoke skip ho jayega.
  addProvider(providers, 'deepseek', env.DEEPSEEK_KEYS,
    'https://api.deepseek.com',
    ['deepseek-chat'], env.DEEPSEEK_MODELS);

  // ---- Generic slot: koi bhi aur OpenAI-compatible website ----
  // Duniya ki har website ka naam code me likhna possible nahi — nayi sites
  // roz aati hain aur free tiers badalte rehte hain. Isliye ye slot hai:
  // kisi bhi site ka base URL + key + model env me daalo, code change zero.
  // Example: CUSTOM_BASE_URL=https://kisi-site.com/v1
  //          CUSTOM_KEYS=tumhari-key  CUSTOM_MODELS=model-ka-naam
  addProvider(providers,
    String(env.CUSTOM_NAME || '').trim() || 'custom',
    env.CUSTOM_KEYS, env.CUSTOM_BASE_URL,
    [], env.CUSTOM_MODELS);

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

export function listModels(providers) {
  return providers.map(p => ({ provider: p.id, models: p.models }));
}

// Ek provider ke andar key rotation: 429 (rate limit) / 401 (bad key) / 5xx par agli key.
async function callWithRotation(provider, model, messages, tools) {
  const errors = [];
  for (let i = 0; i < provider.keys.length; i++) {
    const idx = (provider.keyIndex + i) % provider.keys.length;
    const key = provider.keys[idx];
    try {
      const res = await fetch(provider.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, tools, tool_choice: 'auto' }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.choices && data.choices[0]) {
        provider.keyIndex = (idx + 1) % provider.keys.length; // agli baar agli key se shuru
        return data.choices[0].message;
      }
      const status = res.status;
      // Gemini error array me bhejta hai: [{ error: {...} }] — dono shape sambhalo.
      const errObj = Array.isArray(data) ? data[0]?.error : data.error;
      const msg = (errObj && (errObj.message || errObj.code)) || `HTTP ${status}`;
      errors.push(`${provider.id} key#${idx + 1}: ${msg}`);
      // Key ki problem (dead/invalid key) par bhi agli key — warna ek kharab key poora provider maar degi.
      const keyProblem = /api key|invalid key|unauthenticated|permission/i.test(msg);
      if (status === 429 || status === 401 || status >= 500 || keyProblem) continue; // agli key try karo
      throw new Error(`${provider.id}: ${msg}`); // baaki 400 jaisi galti — key badalne se nahi sudhregi
    } catch (e) {
      if (e.message.startsWith(provider.id + ':')) throw e;
      errors.push(`${provider.id}: ${e.message}`); // network error — agli key try karo
    }
  }
  throw new Error(`Sab keys fail (${provider.id}): ` + errors.join(' | '));
}

// Model resolve karo: 'auto' ya specific naam.
// Auto = HAR provider ka HAR model order me try karo (provider order pehle,
// phir us provider ki model list ka order), wahi messages (query + context)
// har attempt ko bhejo, pehla success jeetta hai.
// Specific = sirf wahi model, silently dusra provider/model kabhi nahi —
// provider filter bhi specific choice par ignore hota hai.
export async function chat(providers, requestedModel, messages, tools, providerFilter = null) {
  if (!providers.length) {
    throw new Error('Koi provider configure nahi hai. Server par koi ek KEYS env set karo: META_KEYS / GROQ_KEYS / GEMINI_KEYS / OPENROUTER_KEYS / MISTRAL_KEYS / SAMBANOVA_KEYS / COHERE_KEYS / NVIDIA_KEYS / CEREBRAS_KEYS / CLOUDFLARE_KEYS / ZAI_KEYS / DEEPSEEK_KEYS / CUSTOM_KEYS.');
  }

  if (!requestedModel || requestedModel === 'auto') {
    const list = providerFilter ? providers.filter(p => p.id === providerFilter) : providers;
    if (providerFilter && !list.length) {
      throw new Error(`Provider "${providerFilter}" configure nahi hai — uski KEYS Azure ke Environment variables me add karo, koi code change nahi chahiye. Configure hue providers: ${providers.map(p => p.id).join(', ')}`);
    }
    const errors = [];
    for (const p of list) {
      for (const model of p.models) {
        try {
          const msg = await callWithRotation(p, model, messages, tools);
          return { provider: p.id, model, message: msg };
        } catch (e) { errors.push(`${p.id}/${model}: ${e.message}`); }
      }
    }
    throw new Error('Auto mode: sab providers fail. ' + errors.join(' || '));
  }

  const p = providers.find(x => x.models.includes(requestedModel));
  if (!p) {
    const all = providers.flatMap(x => x.models).join(', ');
    throw new Error(`Model "${requestedModel}" nahi mila. Available: ${all || 'koi nahi'}`);
  }
  const msg = await callWithRotation(p, requestedModel, messages, tools);
  return { provider: p.id, model: requestedModel, message: msg };
}
