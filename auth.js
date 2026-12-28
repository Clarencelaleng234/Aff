// Sign in with Discord (OAuth 2.0), server-member whitelist, and the shared games/scripts library.
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const GUILD_ID = process.env.DISCORD_GUILD_ID || "1586301206052081818"; // your Discord server's ID
const ADMIN_ROLE_ID = process.env.DISCORD_ADMIN_ROLE_ID || "1586756273272004832";
const ACCESS_ROLE_ID = process.env.DISCORD_ACCESS_ROLE_ID || "1586795718033547294"; // given by /redeemkey, opens the dashboard // members with this role are admins
const DB = path.join(process.env.DATA_DIR || __dirname, "data.json");
const source = [DB, path.join(__dirname, "seed.json")].find((f) => fs.existsSync(f));
const db = { users: {}, keys: {}, places: [], scripts: [], ...(source && JSON.parse(fs.readFileSync(source, "utf8"))) };
// Keys and Roblox links also live in a Redis-style store (Render Key Value) so they survive redeploys.
const store = require("./store");
const STORE_KEY = "au:db";
let storeOk = !store.enabled, pushTimer = null;
const pushStore = async () => {
  clearTimeout(pushTimer); pushTimer = null;
  if (!store.enabled || !storeOk) return;
  try { await store.set(STORE_KEY, JSON.stringify(db)); } catch (e) { console.error("Could not save to the store:", e.message); }
};
const normPlaces = () => { db.places = (db.places || []).map((p) => (typeof p === "string" ? { id: p, tag: "" } : { id: String(p.id), tag: String(p.tag || "") })); };
normPlaces();
const save = () => {
  try { fs.writeFileSync(DB + ".tmp", JSON.stringify(db, null, 1)); fs.renameSync(DB + ".tmp", DB); } catch (e) { console.error("Could not write data.json:", e.message); }
  if (store.enabled && !pushTimer) pushTimer = setTimeout(pushStore, 300);
};
async function loadStore() { // returns true when the store answered
  try {
    const raw = await store.get(STORE_KEY);
    if (raw) { Object.assign(db, JSON.parse(raw)); normPlaces(); } // saved data wins over the seed file
    storeOk = true;
    if (!raw) await pushStore(); // first run: put what we have there
    console.log(raw ? "Loaded saved data from the store." : "Store was empty, saved the starting data.");
    return true;
  } catch (e) { console.error("Store not reachable yet:", e.message); return false; }
}
const ready = !store.enabled ? Promise.resolve() : loadStore().then((ok) => {
  if (!ok) { const t = setInterval(async () => { if (await loadStore()) clearInterval(t); }, 15000); }
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => { await pushStore(); process.exit(0); }); // a redeploy sends SIGTERM
const pending = new Map(), sessions = new Map(), hits = new Map();
const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "1586303060932829349";
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "mWOmN9DLQVZT6J73cz1ZxZc6EAwqBjOt";
const REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || "https://auronyxbeta.onrender.com/";
const API = "https://discord.com/api/v10";
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

async function discord(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (res?.status === 404) return null; // not a member of the server
  if (res && (res.status === 401 || (options.method === "POST" && res.status === 400)))
    fail(401, "Discord sign-in failed. Start again.");
  if (!res || !res.ok) fail(502, "Discord is not answering. Try again in a minute.");
  return res.json();
}
async function membership(accessToken) {
  const member = await discord(`${API}/users/@me/guilds/${GUILD_ID}/member`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!member) return null;
  const admin = !!ADMIN_ROLE_ID && member.roles.includes(ADMIN_ROLE_ID);
  const access = admin || member.roles.includes(ACCESS_ROLE_ID);
  return { member, admin, access, role: admin ? "Admin" : "Member" };
}
function readBody(req) {
  if (!String(req.headers["content-type"]).startsWith("application/json")) fail(415, "Send JSON.");
  return new Promise((ok, no) => {
    let s = "";
    req.on("data", (c) => { s += c; if (s.length > 60000) { req.destroy(); no(new Error("Too large")); } });
    req.on("end", () => { try { ok(JSON.parse(s || "{}") || {}); } catch { no(Object.assign(new Error("Bad JSON."), { status: 400 })); } });
  });
}
const token = () => crypto.randomBytes(24).toString("hex");
const cookie = (req, name) => new RegExp(`(?:^|; )${name}=([a-f0-9]+)`).exec(req.headers.cookie || "")?.[1];
const sid = (req) => cookie(req, "au");
const setCookie = (req, res, name, value, age) => res.setHeader("set-cookie",
  `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`);

async function session(req) {
  const s = sessions.get(sid(req));
  if (!s || s.expires < Date.now()) fail(401, "Sign in first.");
  if (db.users[s.id]?.paused) fail(403, "An admin paused your access.");
  if (Date.now() - s.checked > 60000) { // leaving the group or losing a rank takes effect quickly
    const found = await membership(s.accessToken);
    if (!found) { sessions.delete(sid(req)); fail(403, "You are no longer in the server."); }
    Object.assign(s, { role: found.role, admin: found.admin, access: found.access, checked: Date.now() });
  }
  return s;
}
function me(s) {
  const u = db.users[s.id];
  return { username: s.username, displayName: u.displayName, role: s.role, admin: s.admin, discordId: s.id,
    avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${s.id}/${u.avatar}.png?size=128` : null,
    roblox: u.roblox || null, key: db.keys[s.id] || null, access: !!s.access };
}
function issueKey(userId) { // replaces any earlier key for this member
  const part = () => crypto.randomBytes(3).toString("hex").toUpperCase();
  db.keys[userId] = `AU-${part()}-${part()}-${part()}`;
  save();
  return db.keys[userId];
}


// ---- in-game bridge: the website queues scripts, the game polls for them and sends output back ----
const bridges = new Map(), badKeys = new Map();
const bridgeOf = (id) => { if (!bridges.has(id)) bridges.set(id, { jobs: [], out: [], seq: 0, jobSeq: 0, seen: 0, user: "" }); return bridges.get(id); };
const canBridge = (id) => !!db.keys[id] && !!db.users[id]?.roblox && !db.users[id].paused;
function bridgeOwner(req, b) { // the in-game script proves itself with the AU key + the Roblox account linked to it
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0], h = badKeys.get(ip);
  if (h && h.reset > Date.now() && h.n >= 30) fail(429, "Too many wrong keys. Wait 10 minutes.");
  const key = String(b.key || "").trim().toUpperCase(), names = [b.user, b.display].map((x) => String(x || "").toLowerCase());
  for (const [id, k] of Object.entries(db.keys))
    if (k === key && canBridge(id) && names.includes(String(db.users[id].roblox.name).toLowerCase())) return id;
  if (h && h.reset > Date.now()) h.n++; else badKeys.set(ip, { n: 1, reset: Date.now() + 600000 });
  fail(401, "Bad key, or this Roblox account is not the one linked to it.");
}

async function handle(req, res, url) {
  const p = url.pathname, m = req.method;
  if (p === "/api/login/start" && m === "POST") {
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0], h = hits.get(ip);
    if (h && h.reset > Date.now()) { if (++h.n > 20) fail(429, "Too many tries. Wait 10 minutes."); }
    else hits.set(ip, { n: 1, reset: Date.now() + 600000 });
    if (!CLIENT_ID || !CLIENT_SECRET || !GUILD_ID) fail(500, "Discord sign-in is not set up.");
    const state = token();
    for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
    pending.set(state, { expires: Date.now() + 600000 });
    setCookie(req, res, "rs", state, 600); // ties this sign-in to this browser
    const query = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
      scope: "identify guilds.members.read connections", response_type: "code", state });
    return { url: `https://discord.com/oauth2/authorize?${query}` };
  }
  if (p === "/api/login/verify" && m === "POST") {
    const { code, state } = await readBody(req), t = pending.get(state);
    if (!t || t.expires < Date.now() || state !== cookie(req, "rs")) fail(400, "That sign-in expired. Start again.");
    pending.delete(state); // one use only
    const { access_token } = await discord(`${API}/oauth2/token`, { method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code: String(code), redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID, client_secret: CLIENT_SECRET }) });
    const found = await membership(access_token);
    if (!found) fail(403, "Not whitelisted. Join the Discord server first, then try again.");
    const { user, nick } = found.member, { role, admin } = found;
    const u = (db.users[user.id] ||= { displayName: nick || user.global_name || user.username, paused: false });
    const links = await discord(`${API}/users/@me/connections`, { headers: { authorization: `Bearer ${access_token}` } });
    const linked = (links || []).find((c) => c.type === "roblox" && c.verified);
    if (linked) u.roblox = { id: linked.id, name: linked.name }; // keep a bio-verified account if Discord has none linked
    else u.roblox = u.roblox || null;
    u.avatar = user.avatar || null;
    u.username = user.username; u.role = role; u.admin = admin; save();
    if (u.paused) fail(403, "An admin paused your access.");
    const s = { id: user.id, username: user.username, role, admin, access: found.access, accessToken: access_token, checked: Date.now(), expires: Date.now() + 86400000 };
    const id = token(); sessions.set(id, s);
    setCookie(req, res, "au", id, 86400);
    return me(s);
  }
  if (p === "/api/logout" && m === "POST") { sessions.delete(sid(req)); return { ok: true }; }

  if (p === "/api/bridge/poll" && m === "POST") { // from the game
    const b = await readBody(req), id = bridgeOwner(req, b), br = bridgeOf(id);
    br.seen = Date.now(); br.user = String(b.user || "").slice(0, 40);
    const jobs = br.jobs; br.jobs = []; return { jobs };
  }
  if (p === "/api/bridge/out" && m === "POST") { // from the game
    const b = await readBody(req), id = bridgeOwner(req, b), br = bridgeOf(id);
    for (const line of (Array.isArray(b.lines) ? b.lines : []).slice(0, 50))
      br.out.push({ n: ++br.seq, job: Number(b.job) || 0, kind: ["ok", "err"].includes(b.kind) ? b.kind : "", msg: String(line).slice(0, 400) });
    if (br.out.length > 200) br.out.splice(0, br.out.length - 200);
    return { ok: true };
  }

  const s = await session(req); // everything below needs a signed-in group member
  const admin = () => s.admin || fail(403, "Admins only.");
  if (p === "/api/me") return me(s);
  if (!s.access) fail(403, "Use /redeemkey in the Discord server with your key to unlock the dashboard.");
  if (p === "/api/roblox") { // details for the Whitelist page
    const r = db.users[s.id].roblox;
    if (!r) return { linked: false };
    const get = (url) => fetch(url, { signal: AbortSignal.timeout(8000) }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const [info, thumb] = await Promise.all([get(`https://users.roblox.com/v1/users/${encodeURIComponent(r.id)}`),
      get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodeURIComponent(r.id)}&size=150x150&format=Png`)]);
    return { linked: true, id: r.id, name: info?.name || r.name, displayName: info?.displayName || r.name, created: info?.created || null,
      description: String(info?.description || "").slice(0, 300), avatar: thumb?.data?.[0]?.imageUrl || null,
      whitelisted: canBridge(s.id), role: s.role, hasKey: !!db.keys[s.id] };
  }
  if (p === "/api/library") return { places: db.places, scripts: db.scripts };
  if (p === "/api/name" && m === "POST") {
    db.users[s.id].displayName = String((await readBody(req)).name || "").trim().slice(0, 20) || s.username; save(); return me(s);
  }
  if (p === "/api/places" && (m === "POST" || m === "DELETE")) { // admins only: add a game, change its tag, or remove it
    admin(); const b = await readBody(req), id = String(b.id);
    if (!/^\d{1,19}$/.test(id)) fail(400, "Invalid Place ID.");
    if (m === "DELETE") db.places = db.places.filter((x) => x.id !== id);
    else {
      const tag = String(b.tag || "").trim().slice(0, 24), have = db.places.find((x) => x.id === id);
      if (have) have.tag = tag; else db.places.push({ id, tag });
    }
    save(); return { ok: true };
  }
  if (p === "/api/scripts" && (m === "POST" || m === "DELETE")) {
    admin(); const b = await readBody(req), n = String(b.n || "").trim().slice(0, 40);
    if (m === "POST") {
      const code = String(b.s || "").slice(0, 20000);
      if (!n || !code.trim()) fail(400, "Add a name and the script.");
      if (db.scripts.some((x) => x.n === n)) fail(400, "That name is taken.");
      db.scripts.push({ n, c: String(b.c || "").trim().slice(0, 20) || "General", d: String(b.d || "").slice(0, 120), s: code });
    } else db.scripts = db.scripts.filter((x) => x.n !== n);
    save(); return { ok: true };
  }
  if (p === "/api/users") {
    admin();
    if (m === "POST") {
      const b = await readBody(req), u = db.users[b.id];
      if (!u || u.admin) fail(400, "Admins cannot be paused.");
      u.paused = !!b.paused; save();
    }
    return { users: Object.entries(db.users).map(([id, u]) => ({ id, ...u })) };
  }
  // ---- controller: the website talks to your alt-bot relay for you (the browser cannot call it directly) ----
  if (p === "/api/ctl/bots" || p === "/api/ctl/cmd") {
    if (!canBridge(s.id)) fail(403, "Link Roblox in Discord and get your key first.");
    const q = url.searchParams;
    const relayUrl = new URL(String(q.get("relay") || "https://api-kfqp.onrender.com"));
    const room = String(q.get("room") || "");
    if (relayUrl.protocol !== "https:" || !/\.onrender\.com$/.test(relayUrl.hostname)) fail(400, "The relay must be an https onrender.com address.");
    if (!/^[A-Za-z0-9_-]{3,60}$/.test(room)) fail(400, "Enter your room name first.");
    const target = `${relayUrl.origin}${p === "/api/ctl/bots" ? "/bots" : "/cmd"}?room=${encodeURIComponent(room)}`;
    let r;
    if (p === "/api/ctl/bots") {
      r = await fetch(`${target}&log=${Number(q.get("log")) || 0}`, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    } else {
      if (m !== "POST") fail(405, "POST only.");
      const b = await readBody(req);
      const allowed = ["say", "follow", "unfollow", "come", "tp", "jump", "stop", "autoguns", "defend", "autoreload", "form", "cancel", "loopfollow", "dance", "undance", "sleep", "wake"];
      if (!allowed.includes(String(b.cmd))) fail(400, "Unknown command.");
      r = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ cmd: b.cmd, arg: String(b.arg || "").slice(0, 4000), target: String(b.target || "").slice(0, 50), host: db.users[s.id].roblox.name }) }).catch(() => null);
    }
    if (!r) fail(502, "The relay is not answering (it may be asleep, try again in a minute).");
    if (!r.ok) fail(502, "The relay said HTTP " + r.status + ". Check the room name.");
    return await r.json();
  }
  if (p === "/api/exec" && m === "POST") { // website -> game
    if (!canBridge(s.id)) fail(403, "Link Roblox in Discord and get your key first.");
    const b = await readBody(req), code = String(b.code || "").slice(0, 60000), br = bridgeOf(s.id);
    if (!code.trim()) fail(400, "Type a script first.");
    if (br.jobs.length >= 10) fail(429, "Too many scripts waiting. Is the game connected?");
    const job = { id: ++br.jobSeq, name: String(b.name || "script").slice(0, 40), code };
    br.jobs.push(job);
    return { id: job.id, online: Date.now() - br.seen < 8000 };
  }
  if (p === "/api/bridge") { // website reads status and output
    const br = bridgeOf(s.id), since = Number(url.searchParams.get("since")) || 0;
    return { online: Date.now() - br.seen < 8000, user: br.user, waiting: br.jobs.length, out: br.out.filter((o) => o.n > since), seq: br.seq };
  }
  if (p === "/api/game" || p === "/api/servers") return null; // signed in, let server.js answer
  fail(404, "Not found.");
}
module.exports = { handle, issueKey, db, save, ready, ACCESS_ROLE_ID };
