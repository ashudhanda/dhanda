// ADMIN ONLY — server par chalao. CLI se user kabhi nahi ban sakta, sirf tum bana sakte ho.
// Usage:
//   node scripts/users.js add <id>      (password poochha jayega, do baar)
//   node scripts/users.js remove <id>
//   node scripts/users.js list          (sirf ids dikhengi, password/hash kabhi nahi)
//   node scripts/users.js access <id> <provider1,provider2,...>   (grants set/overwrite karo)
//   node scripts/users.js access <id> list   (us user ki grants dikhao)
//   node scripts/users.js access <id> clear  (us user ki grants hatao)
// Access file me sirf provider ids hote hain — keys kabhi nahi. Grants bina
// restart ke lagti hain (server har /chat aur /models par file dobara padhta hai).
// Admin (DHANDA_ADMIN_USER, warna DHANDA_BOOTSTRAP_USER) ko access file ki
// zaroorat nahi — wo hamesha saare configured providers use kar sakta hai.

import fs from 'node:fs';
import { loadUsers, saveUsers, loadAccess, saveAccess, hashPassword } from '../lib/auth.js';

const FILE = process.env.DHANDA_USERS_FILE || './users.json';
const ACCESS = process.env.DHANDA_ACCESS_FILE || './user-access.json';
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
  const users = loadUsers(FILE);
  if (users[id]) { console.log(`User "${id}" pehle se hai.`); process.exit(1); }
  const [pw1, pw2] = await readPasswords();
  if (!pw1 || pw1 !== pw2) { console.log('Password match nahi hua.'); process.exit(1); }
  users[id] = hashPassword(pw1);
  saveUsers(FILE, users);
  console.log(`User "${id}" ban gaya.`);
} else if (cmd === 'remove') {
  if (!id) { console.log('Usage: node scripts/users.js remove <id>'); process.exit(1); }
  const users = loadUsers(FILE);
  if (!users[id]) { console.log(`User "${id}" nahi mila.`); process.exit(1); }
  delete users[id];
  saveUsers(FILE, users);
  console.log(`User "${id}" hata diya gaya.`);
} else if (cmd === 'list') {
  const ids = Object.keys(loadUsers(FILE));
  console.log(ids.length ? ids.join('\n') : '(koi user nahi)');
} else if (cmd === 'access') {
  if (!id) { console.log('Usage: node scripts/users.js access <id> <provider1,provider2,...> | list | clear'); process.exit(1); }
  const access = loadAccess(ACCESS);
  if (arg === 'list') {
    const grants = access[id];
    console.log(grants && grants.length ? grants.join('\n') : `(koi access nahi — user "${id}" ko koi provider nahi milega)`);
  } else if (arg === 'clear') {
    delete access[id];
    saveAccess(ACCESS, access);
    console.log(`User "${id}" ki access hata di gayi.`);
  } else if (arg) {
    const grants = arg.split(',').map(s => s.trim()).filter(Boolean);
    if (!loadUsers(FILE)[id]) console.log(`Warning: user "${id}" abhi users file me nahi hai — grant phir bhi save ho gayi hai.`);
    access[id] = grants;
    saveAccess(ACCESS, access);
    console.log(`User "${id}" ki access set ho gayi: ${grants.join(', ') || '(koi nahi)'}`);
  } else {
    console.log('Usage: node scripts/users.js access <id> <provider1,provider2,...> | list | clear');
    process.exit(1);
  }
} else {
  console.log('Usage: node scripts/users.js add <id> | remove <id> | list | access <id> <providers...> | list | clear');
  process.exit(1);
}
