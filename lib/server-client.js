// Server fallback — primary server jawab na de to backup server try karo.
//
// Dhanda ke do server hain (Azure primary, Render standby) aur dono ek
// hi shared database (Turso) padhte hain, isliye session token dono par
// chalta hai. CLI pehle primary ko try karta hai; network error, timeout
// ya 5xx aaye to backup par chala jata hai. 4xx (401/403/400) par
// fallback NAHI hota — wo server ka saaf jawab hai, server down nahi hai.

export function serverUrls(env = process.env, defaults = []) {
  const fromList = String(env.DHANDA_SERVER_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
  const single = String(env.DHANDA_SERVER_URL || '').trim();
  const urls = fromList.length ? fromList : (single ? [single] : defaults);
  return [...new Set(urls.map(u => u.replace(/\/+$/, '')))];
}

// Har URL ko order me try karo. Jo server jawab de (5xx ke alawa),
// wahi jeetta hai. Sab fail hon to aakhri error throw karo.
// Returns { res, server } — server wo URL hai jisne jawab diya.
export async function fetchWithFallback(urls, path, options = {}, fetchImpl = fetch) {
  let lastError = null;
  for (const server of urls) {
    try {
      const res = await fetchImpl(server + path, options);
      if (res.status >= 500 && server !== urls[urls.length - 1]) {
        lastError = new Error(`Server HTTP ${res.status}`);
        continue;
      }
      return { res, server };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('Koi server nahi mila.');
}
