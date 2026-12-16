// ADMIN ONLY — server par chalao. CLI se user kabhi nahi ban sakta, sirf tum bana sakte ho.
// Usage:
//   node scripts/users.js add <id>      (password poochha jayega, do baar)
//   node scripts/users.js remove <id>
//   node scripts/users.js list          (sirf ids dikhengi, password/hash kabhi nahi)
//   node scripts/users.js access <id> <provider1,provider2,...>   (grants set/overwrite karo)
//   node scripts/users.js access <id> list   (us user ki grants dikhao)
//   node scripts/users.js access <id> clear  (us user ki grants hatao)
//   node scripts/users.js bulk <file>     (ek saath bahut saare users banao)
// Bulk file format: har line par ek user — `id password` (password me space
// nahi hona chahiye). Khaali lines aur `#` se shuru hone wali lines skip
// hoti hain. Pehle se maujood user kabhi overwrite nahi hota (skip hota hai).
// WARNING: bulk file me plaintext passwords hote hain — use ke baad file
// DELETE kar do, kabhi repo me commit mat karo, kabhi chat me mat bhejo.
// Access file me sirf provider ids hote hain — keys kabhi nahi. Grants bina
// restart ke lagti hain (server har /chat aur /models par file dobara padhta hai).
// Admin (DHANDA_ADMIN_USER, warna DHANDA_BOOTSTRAP_USER) ko access file ki
// zaroorat nahi — wo hamesha saare configured providers use kar sakta hai.

import fs from 'node:fs';
import { deleteSessionsForUser, hashPassword } from '../lib/auth.js';
import { createStorage } from '../lib/storage.js';

// Storage env se chunta hai: TURSO_DATABASE_URL set ho to shared cloud
// database (Azure + Render dono ke users ek jagah), warna local files.
// Turso mode me ye script kahin se bhi chal sakti hai jahan env set ho.
const storage = createStorage();
await storage.init();
const [cmd, id, arg] = process.argv.slice(2);

// TTY par: raw mode me char-by-char padho, kuch echo nahi hota.
// Piped input par: poora stdin ek baar me padho (do lines = do passwords).
function askPasswordRaw(query) {
  return new Promise((resolve) => {
    process.stdout.write(query);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let pw = '';
    const onData = (ch) => {
      const s = ch.toString('utf8');
      if (s === '\r' || s === '\n') {
        process.stdout.write('\n');
        process.stdin.setRawMode(false);
        process.stdin.removeListener('data', onData);
        resolve(pw);
      } else if (s === '\u0003') {
        process.stdout.write('\n');
        process.exit(1);
      } else if (s === '\u007f' || s === '\b') {
        pw = pw.slice(0, -1);
      } else {
        pw += s;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function readPasswords() {
  if (process.stdin.isTTY) {
    const pw1 = await askPasswordRaw('Password: ');
    const pw2 = await askPasswordRaw('Password dobara: ');
    return [pw1, pw2];
  }
  const lines = fs.readFileSync(0, 'utf8').split('\n').map(s => s.replace(/\r$/, ''));
  return [lines[0] || '', lines[1] || ''];
}

if (cmd === 'add') {
  if (!id) { console.log('Usage: node scripts/users.js add <id>'); process.exit(1); }
  if (Object.hasOwn(await storage.loadUsers(), id)) { console.log(`User "${id}" pehle se hai.`); process.exit(1); }
  const [pw1, pw2] = await readPasswords();
  if (!pw1 || pw1 !== pw2) { console.log('Password match nahi hua.'); process.exit(1); }
  const created = await storage.withLock(async () => {
    const users = await storage.loadUsers();
    if (Object.hasOwn(users, id)) return false;
    const sessions = await storage.loadSessions();
    if (deleteSessionsForUser(sessions, id)) await storage.saveSessions(sessions);
    await storage.saveUsers({ ...users, [id]: hashPassword(pw1) });
    return true;
  });
  if (!created) { console.log(`User "${id}" pehle se hai.`); process.exit(1); }
  console.log(`User "${id}" ban gaya.`);
} else if (cmd === 'remove') {
  if (!id) { console.log('Usage: node scripts/users.js remove <id>'); process.exit(1); }
  const removed = await storage.withLock(async () => {
    const users = await storage.loadUsers();
    if (!Object.hasOwn(users, id)) return false;
    const sessions = await storage.loadSessions();
    if (deleteSessionsForUser(sessions, id)) await storage.saveSessions(sessions);
    const access = await storage.loadAccess();
    if (Object.hasOwn(access, id)) {
      delete access[id];
      await storage.saveAccess(access);
    }
    delete users[id];
    await storage.saveUsers(users);
    return true;
  });
  if (!removed) { console.log(`User "${id}" nahi mila.`); process.exit(1); }
  console.log(`User "${id}" aur uske sessions aur provider grants hata diye gaye.`);
} else if (cmd === 'list') {
  const ids = Object.keys(await storage.loadUsers());
  console.log(ids.length ? ids.join('\n') : '(koi user nahi)');
} else if (cmd === 'access') {
  if (!id) { console.log('Usage: node scripts/users.js access <id> <provider1,provider2,...> | list | clear'); process.exit(1); }
  if (arg === 'list') {
    const grants = (await storage.loadAccess())[id];
    console.log(grants && grants.length ? grants.join('\n') : `(koi access nahi — user "${id}" ko koi provider nahi milega)`);
  } else if (arg === 'clear') {
    await storage.withLock(async () => {
      const access = await storage.loadAccess();
      delete access[id];
      await storage.saveAccess(access);
    });
    console.log(`User "${id}" ki access hata di gayi.`);
  } else if (arg) {
    const grants = arg.split(',').map(s => s.trim()).filter(Boolean);
    await storage.withLock(async () => {
      if (!Object.hasOwn(await storage.loadUsers(), id)) console.log(`Warning: user "${id}" abhi users me nahi hai — grant phir bhi save ho gayi hai.`);
      await storage.saveAccess({ ...(await storage.loadAccess()), [id]: grants });
    });
    console.log(`User "${id}" ki access set ho gayi: ${grants.join(', ') || '(koi nahi)'}`);
  } else {
    console.log('Usage: node scripts/users.js access <id> <provider1,provider2,...> | list | clear');
    process.exit(1);
  }
} else if (cmd === 'bulk') {
  const bulkFile = id;
  if (!bulkFile) { console.log('Usage: node scripts/users.js bulk <file>  (file format: har line par `id password`)'); process.exit(1); }
  let content;
  try {
    content = fs.readFileSync(bulkFile, 'utf8');
  } catch (e) {
    console.log(`Bulk file nahi mili ya padhi nahi gayi: ${bulkFile} — ${e.message}`);
    process.exit(1);
  }
  console.log('WARNING: bulk file me plaintext passwords hote hain — use ke baad file DELETE kar do, kabhi repo me commit mat karo, kabhi chat me mat bhejo.');
  const additions = [];
  let failed = 0;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue; // khaali / comment line skip
    const parts = line.split(/\s+/);
    const uid = parts[0] || '';
    const pw = parts[1] || '';
    if (!uid) { console.log('failed: (id nahi mila) — khaali id'); failed++; continue; }
    if (!pw) { console.log(`failed: ${uid} — password nahi mila`); failed++; continue; }
    additions.push([uid, pw]);
  }
  const { created, skipped } = await storage.withLock(async () => {
    const users = Object.assign(Object.create(null), await storage.loadUsers());
    const sessions = await storage.loadSessions();
    let revoked = 0;
    let created = 0;
    let skipped = 0;
    for (const [uid, pw] of additions) {
      if (Object.hasOwn(users, uid)) { console.log(`skipped (pehle se hai): ${uid}`); skipped++; continue; }
      users[uid] = hashPassword(pw);
      revoked += deleteSessionsForUser(sessions, uid);
      created++;
      console.log(`created: ${uid}`);
    }
    if (revoked) await storage.saveSessions(sessions);
    if (created) await storage.saveUsers(users);
    return { created, skipped };
  });
  console.log(`Bulk khatam: ${created} ban gaye, ${skipped} skip hue, ${failed} fail hue.`);
} else {
  console.log('Usage: node scripts/users.js add <id> | remove <id> | list | access <id> <providers...> | list | clear | bulk <file>');
  process.exit(1);
}
