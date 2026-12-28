# Dhanda

Personal terminal coding agent. VS Code ke terminal me chalta hai, simple JSX, CSS, HTML aur JavaScript likhta hai. Files padhta hai, likhta hai, aur tumhari permission se commands chalata hai. PC par koi API key ya setup nahi chahiye.

## Install

```bash
npm install -g dhanda
```

## Use

Apne project ke directory me terminal kholo aur chalao:

```bash
dhanda
```

Pehli baar ID + password poochha jayega (jo admin ne diya ho). Password type karte waqt screen par nahi dikhega. Uske baad session save ho jata hai, dobara login nahi lagega.

Bas apna kaam normal language me likho:

```
is project me login page banao
Header ka color blue kar do
ye error kyun aa raha hai, fix karo
```

Shell command chalane se pehle exact command dikhega — allow karne ke liye `y` ya `approve` likho. File edit se pehle diff aur approval chahiye to `dhanda --review-writes` chalao.

## Commands

Chat me `/` likhkar Enter dabao to quick menu khul jata hai. Command ka aadha naam likhkar Tab se complete karo.

| Command | Kaam |
|---|---|
| `/model [name\|number]` | Model chuno |
| `/models` | Available models dekho |
| `/autoswitch` | Wapas auto rotation par jao |
| `/provider <name>` | Sirf us provider ke models use karo |
| `/provider list` / `/provider auto` | Providers dekho / filter hatao |
| `/server [azure\|render]` | Server dekho ya badlo |
| `/whoami` | User, server, provider, model dekho |
| `/read <file>` | File padhkar AI ko do |
| `/memory` | Is project ki memory dekho |
| `/remember <fact>` | Ek fact hamesha ke liye yaad rakho |
| `/ss [message]` | Pura screen ka screenshot attach karo (Windows) |
| `/image "path" [text]` | PNG, JPEG ya WebP attach karo |
| `/skipshot` | Pending screenshots hatao |
| `/retry` | Last failed message dobara bhejo |
| `/quotes [category]` | Ek quote dikhao |
| `/clear` | Nayi chat shuru karo |
| `/logout` | Logout karke band karo |
| `/delete` | Dhanda PC se hatane ka tareeka |
| `/help` | Saari commands ki list |
| `/exit` | Band karo |

Terminal se bhi:

```bash
dhanda -m <model>        # specific model se chat
dhanda --list-models     # available models
dhanda --version         # version
dhanda --logout          # logout
dhanda --review-writes   # edit se pehle diff + approval
```

## Screenshot

Sabse aasan: chat me `/ss` likho — pura screen capture hokar attach ho jayega, phir apna message likho. Ya ek saath: `/ss ye error kya hai?`

Windows par `Win+Shift+S` se screenshot copy karne par bhi Dhanda khud detect karke attach kar deta hai. Lagatar 8 screenshot tak ek message me ja sakte hain. Ignore karna ho to `/skipshot`.

Saved image ke liye: `/image "path"` (3 MB tak).

## Memory aur chat

Har project ki memory aur poori chat sirf tumhare PC par `~/.dhanda/` me save hoti hai — server par kabhi nahi. Terminal band karke dobara kholo usi directory me, pichli chat wapas aa jayegi. Nayi chat ke liye `/clear`.

## Model aur server

Default auto mode hai: ek model fail ho to wahi sawaal agle model ko jata hai. `/model` se specific model chuno to sirf wahi chalega, silently switch nahi hoga.

Do server hain — Azure (primary) aur Render (standby). Ek jawab na de to Dhanda khud doosre par switch ho jata hai, login aur chat bache rehte hain. `/server` se khud bhi badal sakte ho.

## Update / remove

```bash
npm install -g dhanda     # update
```

Hatana ho to chat me `/delete` likho — ye session, memory, saved chat aur package, sab saaf kar dega. Tumhari project files kabhi delete nahi hoti.
