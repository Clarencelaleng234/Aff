// Roblox group whitelist, roles, and the shared games/scripts library.
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const GROUP_ID = Number(process.env.GROUP_ID) || 34777999;
const ADMIN_MIN_RANK = Number(process.env.ADMIN_MIN_RANK) || 254; // owner is 255
const DB = path.join(process.env.DATA_DIR || __dirname, "data.json");
const db = JSON.parse(fs.readFileSync(fs.existsSync(DB) ? DB : path.join(__dirname, "seed.json"), "utf8"));
const save = () => { fs.writeFileSync(DB + ".tmp", JSON.stringify(db, null, 1)); fs.renameSync(DB + ".tmp", DB); };
const pending = new Map(), sessions = new Map(), hits = new Map();
const WORDS = "apple river tiger cloud maple stone ocean candle garden rocket silver pepper window forest button marble".split(" ");
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

async function roblox(url, body) {
  const res = await fetch(url, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (!res || !res.ok) fail(502, "Roblox is not answering. Try again in a minute.");
  return res.json();
}
async function groupRole(id) {
  const j = await roblox(`https://groups.roblox.com/v2/users/${id}/groups/roles`);
  return (j.data || []).find((g) => g.group.id === GROUP_ID)?.role;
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
const sid = (req) => /(?:^|; )au=([a-f0-9]+)/.exec(req.headers.cookie || "")?.[1];

async function session(req) {
  const s = sessions.get(sid(req));
  if (!s || s.expires < Date.now()) fail(401, "Sign in first.");
  if (db.users[s.id]?.paused) fail(403, "An admin paused your access.");
  if (Date.now() - s.checked > 60000) { // leaving the group or losing a rank takes effect quickly
    const role = await groupRole(s.id);
    if (!role) { sessions.delete(sid(req)); fail(403, "You are no longer in the group."); }
    Object.assign(s, { role: role.name, admin: role.rank >= ADMIN_MIN_RANK, checked: Date.now() });
  }
  return s;
}
const me = (s) => ({ username: s.username, displayName: db.users[s.id].displayName, role: s.role, admin: s.admin });

async function handle(req, res, url) {
  const p = url.pathname, m = req.method;
  if (p === "/api/login/start" && m === "POST") {
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0], h = hits.get(ip);
    if (h && h.reset > Date.now()) { if (++h.n > 20) fail(429, "Too many tries. Wait 10 minutes."); }
    else hits.set(ip, { n: 1, reset: Date.now() + 600000 });
    const name = String((await readBody(req)).username || "").trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) fail(400, "Enter your Roblox username, not your display name.");
    const user = (await roblox("https://users.roblox.com/v1/usernames/users", { usernames: [name], excludeBannedUsers: true })).data?.[0];
    if (!user) fail(404, "Roblox has no user with that name.");
    if (!(await groupRole(user.id))) fail(403, "Not whitelisted. Join the group first, then try again.");
    const ticket = token(), code = Array.from({ length: 5 }, () => WORDS[crypto.randomInt(WORDS.length)]).join(" ");
    for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
    pending.set(ticket, { user, code, expires: Date.now() + 600000 });
    return { ticket, code };
  }
  if (p === "/api/login/verify" && m === "POST") {
    const { ticket } = await readBody(req), t = pending.get(ticket);
    if (!t || t.expires < Date.now()) fail(400, "That code expired. Start again.");
    const profile = await roblox(`https://users.roblox.com/v1/users/${t.user.id}`);
    const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
    if (!norm(profile.description).includes(norm(t.code))) fail(403, "Code not found in your About section yet. Save it, then try again.");
    const role = await groupRole(t.user.id);
    if (!role) fail(403, "You are not in the group.");
    pending.delete(ticket);
    const u = (db.users[t.user.id] ||= { displayName: profile.displayName, paused: false });
    u.username = profile.name; u.role = role.name; u.admin = role.rank >= ADMIN_MIN_RANK; save();
    if (u.paused) fail(403, "An admin paused your access.");
    const s = { id: t.user.id, username: profile.name, role: role.name, admin: u.admin, checked: Date.now(), expires: Date.now() + 86400000 };
    const id = token(); sessions.set(id, s);
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    res.setHeader("set-cookie", `au=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secure}`);
    return me(s);
  }
  if (p === "/api/logout" && m === "POST") { sessions.delete(sid(req)); return { ok: true }; }

  const s = await session(req); // everything below needs a signed-in group member
  const admin = () => s.admin || fail(403, "Admins only.");
  if (p === "/api/me") return me(s);
  if (p === "/api/library") return { places: db.places, scripts: db.scripts };
  if (p === "/api/name" && m === "POST") {
    db.users[s.id].displayName = String((await readBody(req)).name || "").trim().slice(0, 20) || s.username; save(); return me(s);
  }
  if (p === "/api/places" && (m === "POST" || m === "DELETE")) {
    admin(); const id = String((await readBody(req)).id);
    if (!/^\d{1,19}$/.test(id)) fail(400, "Invalid Place ID.");
    db.places = db.places.filter((x) => x !== id); if (m === "POST") db.places.push(id); save(); return { ok: true };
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
  if (p === "/api/game" || p === "/api/servers") return null; // signed in, let server.js answer
  fail(404, "Not found.");
}
module.exports = { handle };
