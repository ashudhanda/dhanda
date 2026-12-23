# Dhanda

VS Code terminal ke liye React coding assistant. Dhanda simple JSX, CSS, HTML aur JavaScript likhta hai. Naye project mein reusable JSX ke liye src/components aur page JSX ke liye src/pages use karta hai.

## User ka kaam (bas itna hi)

```bash
npm install -g dhanda
dhanda
```

Pehli baar ID + password poochha jayega (jo admin ne diya ho) — password type karte waqt screen par nahi dikhega. Uske baad session save ho jayega, dobara login nahi poochha jayega. PC par koi env var, koi key, koi extra setup nahi chahiye.
VS Code mein React project folder kholo aur integrated terminal se `dhanda` chalao. `/` aur Enter se menu kholo. ↑/↓ aur Enter se Model, Provider, Image ya Screenshot chuno. Auto pehle available configured model se shuru hota hai.

## Design (ek line me)

**CLI (PC) ↔ Backend server (keys + user accounts) ↔ Meta / Groq / Gemini / OpenRouter + baaki free providers**

- PC par koi API key nahi rehti. Key sirf server ke env vars me hai.
- Tools (file padhna/likhna, command chalana) PC par chalte hain — files to PC ki hain.
- AI project ke andar nested folders aur poori files direct likh sakta hai. Diff aur confirmation ke liye `dhanda --review-writes` use karo. Shell command se pehle exact command aur folder dikhte hain. `y` ya `approve` se allow karo.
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
- Admin user remove kare to us ID ke sessions aur provider grants bhi delete hote hain.

## Project memory (v0.5.0) — Dhanda ko yaad rehta hai tum kis kaam par the

Har project ki memory **sirf is PC par** `~/.dhanda/memory/<project>-<hash>.json` me save hoti hai — server par kabhi save nahi hoti, repo me kabhi nahi jati. Project (working directory) badlo to memory badal jati hai. Restart ke baad dobara kholo to Dhanda bolega: `Continuing: <task>`.

Yaad rakhta hai: current task (ek line), facts, open todos, files read/written, last error, last 3 screenshot summaries, last 6 turns. Sab local extraction hai — koi extra AI call nahi. Caps lage hain taaki token budget na khaye (facts/todos/files max 10, turns max 6, context block ~2000 chars se chhota).

```
/memory                is project ke baare me kya yaad hai, dikhao
/remember <fact>       ek fact hamesha ke liye yaad rakho
/clear                 nayi chat — saved chat history saaf, project memory SAHI rehti hai
```
`/delete confirm` session directory ke saath project memory bhi delete karta hai.

## Chat persistence (v0.8.0) — terminal band ho to bhi chat yaad rehti hai

Puri chat har message ke baad **sirf is PC par** `~/.dhanda/chats/<project>-<hash>.json` me save hoti hai. Terminal band/delete karke Dhanda dobara kholo usi directory me — pichli chat restore ho jayegi (`Pichli chat restore ho gayi (N messages)`) aur AI ko pura context milega, dobara sab batana nahi padega. Screenshots disk par save nahi hoti, unki jagah sirf note rehta hai. Nayi chat ke liye `/clear` — saved history saaf ho jayegi, project memory rehti hai. Caps: last 120 messages, taaki token budget aur server body limit safe rahe.

Ye cap live chat context par bhi lagti hai. Jaldi bheje gaye messages ek-ek karke process honge. `/remember` ka fact agle AI request mein include hota hai.

## Screenshots and images

`/image "path"` se PNG, JPEG ya WebP attach karo. Phir prompt likho ya image-only request ke liye Enter dabao. Ek image 3 MB tak ho sakti hai. `/image "path" message` turant bhejta hai.

Windows par pehla successful jawab aane par Dhanda ki capture JPEG Recycle Bin mein jaati hai. Agle tool requests text summary use karte hain. Failed request ke screenshots `/retry` ke liye available hote hain. Manually attach ki gayi image ki original file apni jagah rehti hai.

Sabse aasan tareeka: chat me `/ss` likho — Dhanda khud **pura screen** (saare monitors) ka screenshot leke attach kar dega, phir apna message likho. Ya `/ss ye error kya hai?` likho — screenshot ke saath message turant bhej diya jayega. Win+Shift+S ki zaroorat nahi.

Clipboard wala tareeka bhi hai:

1. Windows par `Win+Shift+S` se screenshot copy karo.
2. Dhanda background me har 1 second me clipboard check karta hai aur bolega: `Screenshot 1 attached`.
3. Lagatar aur screenshot lo — jaise ek ke baad ek 4 screenshot — sab queue me judte jayenge: `Screenshot 2 attached`, `Screenshot 3 attached`, `Screenshot 4 attached`. Zyada se zyada 8 ek message me.
4. Message type karke bhejo — sab screenshots ek hi message me, order ke saath attach hongi, aur jawab sabko ek saath dekh ke aayega. Ignore karna ho to `/skipshot` likho, saari pending screenshots hat jayengi.

Windows clipboard detection background mein chalti hai. Text request PowerShell capture ka wait nahi karti. Captures 1280px tak JPEG mein compress hote hain. Combined chat request limit 5 MB hai. Clipboard detection band karne ke liye `DHANDA_NO_CLIPBOARD=1` set karo.

Backend images ko supported vision model par route karta hai. Supported Meta Spark, Ember aur Wonder models bhi screenshot input le sakte hain. Server par `DHANDA_VISION_MODELS` se list configure kar sakte ho.

## Chat me shortcuts

Quick menu ke liye `/` likhkar Enter dabao. Command ka prefix likhkar Tab se complete karo.

```
/model [name|number]   Auto ya model chuno. Picker mein number ya ↑/↓ + Enter use karo.
  example: /model 2  ya  /model gemini-2.5-flash
/models                available models dekho
/provider              arrow menu se provider chuno
/server [name|number]  server dekho/badlo (azure ya render)
/image "path" [text]    PNG, JPEG ya WebP attach karo
/ss [message]          pura screen ka screenshot attach karo
/retry                 last failed prompt isi session mein dobara bhejo
/clear                 nayi chat (saved history saaf)
/logout                logout karke band karo
/help                  shortcuts ki list
/exit                  band karo
```

`/retry` screenshot aur poore ho chuke tool steps ke results saath rakhta hai. `/skipshot` se retry ke screenshots hata sakte ho.

Do server hain — Azure (primary) aur Render (standby), dono ek hi shared database padhte hain isliye login aur chat dono par chalte hain. `/server` se khud badal sakte ho (`/server render`, `/server azure`, ya number). Ek server jawab na de (network error, timeout ya 5xx) to CLI khud doosre par switch ho jata hai aur bata bhi deta hai; choice yaad rehti hai. Apna server chalana ho to `DHANDA_SERVER_URL` ya `DHANDA_SERVER_URLS` (comma list) env var set karo — env hamesha baked defaults se jeetta hai.

Startup flags bhi hain: `dhanda -m <model>` (specific model se shuru), `dhanda --list-models`, `dhanda --logout`.

## Model select

- **Default (auto):** order Meta → Groq → Gemini → OpenRouter → baaki free providers. Jo provider configure nahi hai, wo skip hota hai — isliye OpenRouter-only setup par auto seedha OpenRouter chalata hai.
- **Specific:** `-m` ya `/model` se jo model chuno, sirf wahi chalega — silently switch nahi hoga.
- Agar ek model naam kai providers mein hai, `/model <number>` ya `/model <provider>/<model>` se exact provider chuno. `/provider` auto mode mein text aur screenshot dono par apply hota hai.

## Server setup (EK BAAR, publish se pehle)

```bash
# env vars set karo (comma-separated keys, 1-10 ya jitni hon)
OPENROUTER_KEYS=key1 \
OPENROUTER_MODELS=nvidia/nemotron-3-ultra-550b-a55b:free \
GROQ_KEYS=key1,key2 \
GEMINI_KEYS=key1,key2 \
META_KEYS=key1 \
META_BASE_URL=https://api.meta.ai/v1 \
META_MODELS=muse-spark-1.3,muse-wonder-1.0 \
node server.js
```
Poori list `.env.example` me hai — jo provider nahi chahiye, uski keys khali chhodo, wo skip ho jayega. Host par terminal na mile to `DHANDA_BOOTSTRAP_USER` + `DHANDA_BOOTSTRAP_PASSWORD` env vars se user ban jayega (server start par, hash karke).

- **Meta:** Backend par `META_KEYS` ya `MODEL_API_KEY` set karo. Dhanda har allowed key ke live model catalog ko cache karta hai. `META_MODELS` preference order aur fallback deta hai. Coding ke liye chat model chuno. Contributor variants explicitly select karne par use hote hain. [Meta model list](https://dev.meta.ai/docs/api-reference/models/list-models)
- **Deploy (current host: Azure App Service, Free F1, Central India):** Deployment Center me repo `ashudhanda/dhanda` (branch `main`) connect karo, Startup Command `npm start`, aur Application settings me keys daalo. App Service ka `/home/site/wwwroot` writable hai, to `./users.json` default hi chalega (SnapDeploy par read-only tha, isliye wahan `/tmp` chahiye tha). Alternative: Render (`render.yaml` service bana dega, `sync: false` wali values dashboard me set karo, file me kabhi nahi).
- **Rate limits:** chat har user ke liye 120 req/min, login har IP ke liye 10 req/min.
- Alternative hosting: Railway free tier, ya apna ek PC + Tailscale private network (URL public hi nahi hoga).

## Key rotation (kaise kaam karti hai)

- Har provider ki keys round-robin chalti hain (load spread hota hai).
- Kisi key par **429 (rate limit) / 401 (bad key) / 5xx / key-error** aaye to agli key try hoti hai.
- Auto mode me ek provider ki saari keys fail hon to agla provider try hota hai.
- Specific mode me sirf us provider ki keys rotate hoti hain — model switch nahi hota.

## Per-user API keys (v0.6.0) — har person ki alag key

Shared pool ke alawa, admin har person ke liye alag key set kar sakta hai. Sirf Azure ke Environment variables me, kabhi chat / code / PC par nahi.

```bash
# Format: <PROVIDER>_KEYS_<USERID> — USERID uppercase, sirf A-Z 0-9 _
GEMINI_KEYS_ABHISHEK=abhishek-ki-gemini-key
OPENROUTER_KEYS_ADARSH=adarsh-ki-openrouter-key
GROQ_KEYS_ASHISH=ashish-ki-groq-key
```

- Apni key ho to us person ki request **sirf usi key** se jati hai — shared pool ki key uske liye kabhi use nahi hoti, aur uski key kisi aur ke liye kabhi use nahi hoti.
- Apni key na ho to shared pool use hota hai, jaise pehle chalta tha.
- Shared key bilkul na ho, sirf apni key ho, tab bhi provider chalta hai.
- Admin ki apni key ho to sirf wahi use hoti hai, warna admin pool + shared pool.
- Provider access abhi bhi lagta hai — apni key hone se koi provider unlock nahi hota, grant `scripts/users.js access <id> <providers>` se hi milta hai.
- Screenshot / vision bhi apni key se hi jata hai.
- Nayi key add karne par server restart karo (Azure me Save karte hi restart ho jata hai). Code change ya npm republish nahi chahiye.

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

## Tests

```bash
npm test
```
