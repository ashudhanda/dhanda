# dhanda — personal terminal coding agent

Chat + code + file likhna. Bas. Personal use ke liye, 3-4 PC par.

## User ka kaam (bas itna hi)

```bash
npm install -g dhanda
dhanda
```

Pehli baar ID + password poochha jayega (jo admin ne diya ho) — password type karte waqt screen par nahi dikhega. Uske baad session save ho jayega, dobara login nahi poochha jayega. PC par koi env var, koi key, koi extra setup nahi chahiye.
Default model **Muse ka pehla model** hai. Badalna ho to chat me `/model` likho.

## Design (ek line me)

**CLI (PC) ↔ Backend server (keys + user accounts) ↔ Muse / Groq / Gemini**

- PC par koi API key nahi rehti. Key sirf server ke env vars me hai.
- Tools (file padhna/likhna, command chalana) PC par chalte hain — files to PC ki hain.
- Sirf AI wali call server par jati hai, server key laga ke provider ko bhejta hai.
- Backend URL package ke `lib/defaults.js` me baked hai (publish se pehle ek baar bharna hai).
- Chat history server par kabhi save nahi hoti — har request stateless hai, history sirf us PC ke chat me rehti hai.

## Files

- `bin/agent.js` — CLI (`dhanda` command). Login + chat loop + tools + slash commands.
- `server.js` — backend. `GET /`, `POST /login`, `GET /me`, `GET /models`, `POST /chat`.
- `lib/providers.js` — provider registry + key rotation + model select.
- `lib/auth.js` — password hashing (scrypt) + session tokens (30 din).
- `lib/defaults.js` — baked default (server URL). API keys KABHI yahan mat daalo.
- `scripts/users.js` — ADMIN ONLY: user add/remove/list (server par chalao).
- `render.yaml` — Render deploy file.
- `.env.example` — server ke env vars ka format (real keys kabhi isme mat likhna).

## Login + users (sirf admin set kar sakta hai)

User add/remove/list **sirf server par** hota hai — CLI se koi user nahi bana sakta. Yehi tumhara control hai:

```bash
node scripts/users.js add <id>      # password do baar poochha jayega
node scripts/users.js remove <id>
node scripts/users.js list           # sirf ids dikhengi, password/hash kabhi nahi
```

- Har user ki **alag ID + alag password**.
- Password **scrypt hash** me save hota hai (salt ke saath) — plain text kabhi file me nahi rehta.
- Login par server 30 din ka session token deta hai, jo PC par `~/.dhanda/session.json` me save hota hai.
- Logout: `dhanda --logout` ya chat me `/logout`.
- Bina login ke `/chat` aur `/models` par 401 milta hai. Galat password par 401, aur login par per-IP rate limit (10/min) brute force rokne ke liye.
- Server restart ke baad bhi session chalta hai (sessions file me save hote hain). Naya user bina server restart ke chalne lagta hai.

## Chat me shortcuts

```
/model <name|number>   model badlo (bina arg ke list dikhegi)
  example: /model 2  ya  /model gemini-2.0-flash
/models                available models dekho
/clear                 chat history saaf karo
/logout                logout karke band karo
/help                  shortcuts ki list
/exit                  band karo
```

Startup flags bhi hain: `dhanda -m <model>` (specific model se shuru), `dhanda --list-models`, `dhanda --logout`.

## Model select

- **Default (auto):** Muse pehle — Muse ka pehla model chalta hai. Muse configure nahi hai to groq, phir gemini.
- **Specific:** `-m` ya `/model` se jo model chuno, sirf wahi chalega — silently switch nahi hoga.

## Server setup (EK BAAR, publish se pehle)

```bash
# env vars set karo (comma-separated keys, 1-10 ya jitni hon)
MUSE_KEYS=key1 \
MUSE_BASE_URL=https://tumhara-muse-api-base-url/v1 \
MUSE_MODELS=model1,model2 \
GROQ_KEYS=key1,key2 \
GEMINI_KEYS=key1,key2 \
node server.js
```

- **Muse note:** `MUSE_BASE_URL` tumhare key provider ka endpoint daalo (jaise Meta Model API ka base URL). `MUSE_MODELS` me apne saare model names comma-separated daalo.
- **Deploy:** repo ko Render se connect karo — `render.yaml` service bana dega. `sync: false` wali values Render dashboard me set karo, file me kabhi nahi.
- **Rate limits:** chat har user ke liye 120 req/min, login har IP ke liye 10 req/min.
- Alternative hosting: Railway free tier, ya apna ek PC + Tailscale private network (URL public hi nahi hoga).

## Key rotation (kaise kaam karti hai)

- Har provider ki keys round-robin chalti hain (load spread hota hai).
- Kisi key par **429 (rate limit) / 401 (bad key) / 5xx / key-error** aaye to agli key try hoti hai.
- Auto mode me ek provider ki saari keys fail hon to agla provider try hota hai.
- Specific mode me sirf us provider ki keys rotate hoti hain — model switch nahi hota.

## npm publish

```bash
npm login
npm publish
```

Publish se pehle `lib/defaults.js` me server URL bhar dena — warna zero-config nahi chalega.
Dobara publish karna ho to `package.json` me version badhana padega (0.1.0 → 0.1.1).
`dhanda` naam npm registry par free hai (27 Oct 2026 ko check kiya gaya).

## Agle steps (jab chaho)

- Streaming (token aate hi print) — speed ke liye.
- `edit_file` tool (purana text dhoondh ke naya likhna).
- Session save (chat history file me).
