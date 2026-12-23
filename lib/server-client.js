// Server fallback — ek server jawab na de to doosra try karo.
//
// Dhanda ke do server hain (Azure primary, Render standby) aur dono ek
// hi shared database (Turso) padhte hain, isliye session token dono par
// chalta hai. CLI pehle current server ko try karta hai; network error,
// timeout ya 5xx aaye to doosre par chala jata hai. 4xx (401/403/400/429)
// par fallback NAHI hota — wo server ka saaf jawab hai, server down nahi
// hai, aur chat request doosre server par dobara bhejne se wahi message
// do baar process ho sakta hai.

export function serverUrls(env = process.env, defaults = []) {
  const fromList = String(env.DHANDA_SERVER_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
  const single = String(env.DHANDA_SERVER_URL || '').trim();
  const urls = fromList.length ? fromList : (single ? [single] : defaults);
  return [...new Set(urls.map(u => u.replace(/\/+$/, '')))];
}

// Naam wale servers: env override mile to wahi list, warna baked defaults.
// Env wale URL agar kisi known server se match karein to usi ka naam milega,
// warna server1/server2 jaise naam bante hain taaki /server phir bhi chale.
export function namedServers(env = process.env, defaults = []) {
  const urls = serverUrls(env, defaults.map(s => s.url));
  return urls.map((url, i) => {
    const known = defaults.find(s => s.url.replace(/\/+$/, '') === url);
    return known ? { ...known, url } : { name: `server${i + 1}`, label: `Server ${i + 1}`, url };
  });
}

// /server ka argument samjho: naam (azure/render), number (1/2), ya pura URL.
export function pickServer(arg, servers) {
  const wanted = String(arg || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!wanted) return null;
  if (/^\d+$/.test(wanted)) return servers[Number(wanted) - 1] || null;
  return servers.find(s => s.name === wanted || s.label.toLowerCase() === wanted || s.url === wanted) || null;
}

// Failover sirf tab jab server tak baat hi na bani ho ya server khud
// toota ho (5xx). 4xx par nahi — auth/rate-limit/client galti doosre
// server par bhi wahi hogi.
export function shouldFailover(status) {
  return status >= 500;
}

// Har URL ko order me try karo, har ek ko zyada se zyada ek baar —
// ping-pong nahi hoga. Jo server jawab de (5xx ke alawa), wahi jeetta hai.
// options.timeoutMs har attempt ke liye alag ghadi hai: ek hi
// AbortSignal share karne se pehle attempt ka timeout doosre ko bhi
// turant abort kar deta tha, aur Render ka cold start (~50s) chhote
// timeout me kabhi pura hi nahi hota tha.
// Returns { res, server } — server wo URL hai jisne jawab diya.
export async function fetchWithFallback(urls, path, options = {}, fetchImpl = fetch) {
  const { timeoutMs, ...rest } = options;
  let lastError = null;
  for (const server of urls) {
    try {
      const attempt = timeoutMs ? { ...rest, signal: AbortSignal.timeout(timeoutMs) } : rest;
      const res = await fetchImpl(server + path, attempt);
      if (shouldFailover(res.status) && server !== urls[urls.length - 1]) {
        lastError = new Error(`Server HTTP ${res.status}`);
        continue;
      }
      return { res, server };
    } catch (e) {
      lastError = e;
    }
  }
  if (urls.length > 1 && lastError) {
    throw new Error(`Dono server jawab nahi de rahe (${urls.join(', ')}) — last error: ${lastError.message}`);
  }
  throw lastError || new Error('Koi server nahi mila.');
}
