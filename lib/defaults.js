// Zero-config default — publish se pehle server ke URL yahan bharo.
// Uske baad har PC par sirf `npm install -g dhanda` + `dhanda` kaafi hai.
// Login ab per-user hai (ID + password), isliye koi shared token yahan nahi hai.
// API keys KABHI yahan mat daalo — keys sirf server ke env vars me rehti hain.
//
// Teen server: pehla primary (Azure), doosra Render, teesra apna domain
// (api.aditiweb.tech, Render par hi hai) — apna domain college/office
// firewall ki cloud-domain rok se bachne ke chance badhata hai. Chat me
// /server se khud badal sakte ho, aur ek server jawab na de to CLI khud
// doosre par chala jata hai (lib/server-client.js). Saare server ek hi
// shared database (Turso) padhte hain, isliye login sab par chalta hai.
export const DEFAULT_SERVERS = [
  { name: 'azure', label: 'Azure', url: 'https://dhanda-b5h5d6g0cdbfcje0.centralindia-01.azurewebsites.net' },
  { name: 'render', label: 'Render', url: 'https://dhanda-bfe6.onrender.com' },
  { name: 'aditiweb', label: 'AditiWeb', url: 'https://api.aditiweb.tech' },
];
export const DEFAULT_SERVER_URLS = DEFAULT_SERVERS.map(s => s.url);
export const DEFAULT_SERVER_URL = DEFAULT_SERVER_URLS[0];
