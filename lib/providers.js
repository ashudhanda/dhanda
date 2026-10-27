// Providers + key rotation.
// Keys SIRF env vars se aati hain — kabhi code me real key mat likhna.

function splitList(v) {
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

function joinChatUrl(base) {
  const b = String(base || '').replace(/\/+$/, '');
  if (b.endsWith('/chat/completions')) return b;
  return b + '/chat/completions';
}

// Env se provider registry banao. Jo provider ki keys nahi hain, wo skip hota hai.
export function buildProviders(env = process.env) {
  const providers = [];

  const groqKeys = splitList(env.GROQ_KEYS);
  if (groqKeys.length) {
    providers.push({
      id: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
      keys: groqKeys,
      models: splitList(env.GROQ_MODELS).length
        ? splitList(env.GROQ_MODELS)
        : ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
      keyIndex: 0,
    });
  }

  const geminiKeys = splitList(env.GEMINI_KEYS);
  if (geminiKeys.length) {
    providers.push({
      id: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      keys: geminiKeys,
      models: splitList(env.GEMINI_MODELS).length
        ? splitList(env.GEMINI_MODELS)
        : ['gemini-2.5-flash', 'gemini-2.5-pro'],
      keyIndex: 0,
    });
  }

  // Meta (Meta Model API) — provider ka naam 'meta' hai, 'muse' nahi.
  // Verified default base URL: https://api.meta.ai/v1 (OpenAI-compatible).
  // Purana Llama API (api.llama.com) retired hai, isliye default yahi hai.
  // Kisi gateway ka URL ho to META_BASE_URL se override karo.
  const metaKeys = splitList(env.META_KEYS);
  const metaBase = String(env.META_BASE_URL || '').trim() || 'https://api.meta.ai/v1';
  if (metaKeys.length) {
    providers.push({
      id: 'meta',
      baseUrl: joinChatUrl(metaBase),
      keys: metaKeys,
      models: splitList(env.META_MODELS).length
        ? splitList(env.META_MODELS)
        : ['muse-spark-1.3', 'muse-spark-1.2', 'muse-spark-1.1', 'muse-wonder-1.0'],
      keyIndex: 0,
    });
  }

  // Auto/default order: Meta pehle (user ka order), phir groq, phir gemini.
  const order = { meta: 0, groq: 1, gemini: 2 };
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
// Auto = providers ko priority order me try karo (meta -> groq -> gemini), pehla success jeetta hai.
// Specific = sirf wahi model, silently dusra provider/model kabhi nahi.
export async function chat(providers, requestedModel, messages, tools) {
  if (!providers.length) {
    throw new Error('Koi provider configure nahi hai. Server par META_KEYS / GROQ_KEYS / GEMINI_KEYS set karo.');
  }

  if (!requestedModel || requestedModel === 'auto') {
    const errors = [];
    for (const p of providers) {
      if (!p.models.length) continue;
      try {
        const msg = await callWithRotation(p, p.models[0], messages, tools);
        return { provider: p.id, model: p.models[0], message: msg };
      } catch (e) { errors.push(e.message); }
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
