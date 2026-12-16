// Zero-config default — publish se pehle server ke URL yahan bharo.
// Uske baad har PC par sirf `npm install -g dhanda` + `dhanda` kaafi hai.
// Login ab per-user hai (ID + password), isliye koi shared token yahan nahi hai.
// API keys KABHI yahan mat daalo — keys sirf server ke env vars me rehti hain.
//
// Do server: pehla primary (Azure), doosra standby (Render). Primary
// jawab na de to CLI khud standby par chala jata hai (lib/server-client.js).
// Dono server ek hi shared database padhte hain, isliye login dono par
// chalta hai. Render ka URL deploy ke baad yahan add hoga.
export const DEFAULT_SERVER_URLS = [
  'https://dhanda-b5h5d6g0cdbfcje0.centralindia-01.azurewebsites.net',
];
export const DEFAULT_SERVER_URL = DEFAULT_SERVER_URLS[0];
