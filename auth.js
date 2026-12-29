// Sign in with Discord (OAuth 2.0), server-member whitelist, and the shared games/scripts library.
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const GUILD_ID = process.env.DISCORD_GUILD_ID || "1586301206052081818"; // your Discord server's ID
const ADMIN_ROLE_ID = process.env.DISCORD_ADMIN_ROLE_ID || "1586756273272004832";
const ACCESS_ROLE_ID = process.env.DISCORD_ACCESS_ROLE_ID || "1586795718033547294"; // given by /redeemkey, opens the dashboard // members with this role are admins
const DB = path.join(process.env.DATA_DIR || __dirname, "data.json");
const source = [DB, path.join(__dirname, "seed.json")].find((f) => fs.existsSync(f));
const db = { users: {}, keys: {}, places: [], scripts: [], trials: {}, redeemed: {}, freekeys: {}, tasks: [], ...(source && JSON.parse(fs.readFileSync(source, "utf8"))) };
// Keys and Roblox links also live in a Redis-style store (Render Key Value) so they survive redeploys.
const store = require("./store");
const STORE_KEY = "au:db";
let storeOk = !store.enabled, pushTimer = null;
const pushStore = async () => {
  clearTimeout(pushTimer); pushTimer = null;
  if (!store.enabled || !storeOk) return;
  try { await store.set(STORE_KEY, JSON.stringify(db)); } catch (e) { console.error("Could not save to the store:", e.message); }
};
const normPlaces = () => { db.places = (db.places || []).map((p) => (typeof p === "string" ? { id: p, tag: "", free: false } : { id: String(p.id), tag: String(p.tag || ""), free: !!p.free })); };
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
    if (db.users[s.id]) db.users[s.id].access = found.access;
  }
  return s;
}
function me(s) {
  const u = db.users[s.id];
  if (s.access && !db.keys[s.id]) issueKey(s.id); // members with the whitelist role get their paid key automatically
  return { username: s.username, displayName: u.displayName, role: s.role, admin: s.admin, discordId: s.id,
    avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${s.id}/${u.avatar}.png?size=128` : null,
    roblox: u.roblox || null, key: planOf(s) === "free" ? trialOf(s.id).key : keyOf(s.id), plan: planOf(s), access: planOf(s) !== "none", trialEnds: trialOf(s.id)?.expires || null };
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
const TRIAL_MS = 12 * 3600 * 1000; // the free plan: a key that works for 12 hours
const PURCHASE_URL = process.env.PURCHASE_URL || `https://discord.com/channels/${GUILD_ID}`;
const FK_WAIT = 15, fkSess = new Map(), fkClaims = new Map(); // free key steps: seconds to wait on each step, and progress per browser
const SITE_HOSTS = (process.env.SITE_HOSTS || "auronyxbeta.onrender.com,auronyx.pages.dev").toLowerCase().split(",").map((x) => x.trim());
const siteHost = (req) => { const h = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase(); return SITE_HOSTS.includes(h) ? h : null; };
const redirectFor = (req) => (siteHost(req) ? `https://${siteHost(req)}/` : REDIRECT_URI); // the site can be reached on more than one address
const ipOf = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0];
const trialOf = (id) => { const t = db.trials[id]; return t && t.expires > Date.now() ? t : null; };
const planOf = (s) => (s.access || db.redeemed[s.id]) ? "paid" : trialOf(s.id) ? "free" : "none";
const keyOf = (id) => db.keys[id] || trialOf(id)?.key || null;
const uniCache = new Map(); // place id -> universe id, so one game can have several places
async function universeOf(placeId) {
  if (uniCache.has(placeId)) return uniCache.get(placeId);
  try {
    const r = await fetch(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, { signal: AbortSignal.timeout(6000) });
    const u = r.ok && (await r.json()).universeId;
    if (u) { uniCache.set(placeId, String(u)); return String(u); }
  } catch {}
  return null;
}
const isPrisonLife = (place, universe) => String(place) === "155615604" || String(universe) === "73885730"; // arrest only exists there
const NOT_SUPPORTED = "This game is not currently supported by Auronyx.";
async function gameCheck(id, place, universe) { // is the game the script runs in one of the added games for this user's plan?
  const u = db.users[id] || {}, paid = !!(u.admin || u.access || db.redeemed[id] || db.keys[id]); // a key from /generatekey is the paid key
  const here = (p) => p.id === String(place);
  const match = async (list) => {
    if (list.some(here)) return true;
    if (!universe) return false;
    return (await Promise.all(list.map((p) => universeOf(p.id)))).some((x) => x && x === String(universe));
  };
  if (await match(paid ? db.places : db.places.filter((p) => p.free))) return { ok: true };
  if (!paid && await match(db.places)) return { ok: false, reason: "This game is not part of the free plan. Upgrade to use it here." };
  return { ok: false, reason: NOT_SUPPORTED };
}
const canBridge = (id) => !!keyOf(id) && !!db.users[id]?.roblox && !db.users[id].paused;
function bridgeOwner(req, b) { // the in-game script proves itself with the AU key + the Roblox account linked to it
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0], h = badKeys.get(ip);
  if (h && h.reset > Date.now() && h.n >= 30) fail(429, "Too many wrong keys. Wait 10 minutes.");
  const key = String(b.key || "").trim().toUpperCase(), names = [b.user, b.display].map((x) => String(x || "").toLowerCase());
  for (const id of new Set([...Object.keys(db.keys), ...Object.keys(db.trials)]))
    if ((db.keys[id] === key || trialOf(id)?.key === key) && canBridge(id) && names.includes(String(db.users[id].roblox.name).toLowerCase())) return id;
  if (h && h.reset > Date.now()) h.n++; else badKeys.set(ip, { n: 1, reset: Date.now() + 600000 });
  fail(401, "Bad key, or this Roblox account is not the one linked to it.");
}

// Lua run in the game for the Players tab. The player name is checked to be letters, digits or _ before it is put in.
const ACTIONS = {
  goto: String.raw`local P=game:GetService("Players");local t=P:FindFirstChild("__NAME__");local me=P.LocalPlayer
if t and t.Character and me.Character then me.Character:PivotTo(t.Character:GetPivot());print("went to "..t.Name) else print("player not found") end`,
  view: String.raw`local P=game:GetService("Players");local t=P:FindFirstChild("__NAME__");local h=t and t.Character and t.Character:FindFirstChildOfClass("Humanoid")
if h then workspace.CurrentCamera.CameraSubject=h;print("viewing "..t.Name) else print("player not found") end`,
  unview: String.raw`local h=game:GetService("Players").LocalPlayer.Character and game:GetService("Players").LocalPlayer.Character:FindFirstChildOfClass("Humanoid")
if h then workspace.CurrentCamera.CameraSubject=h;print("camera back to you") end`,
  arrest: String.raw`if game.PlaceId~=155615604 and game.GameId~=73885730 then print("arrest only works in Prison Life") return end
local Players,RS,Teams=game:GetService("Players"),game:GetService("ReplicatedStorage"),game:GetService("Teams")
local lp=Players.LocalPlayer;local target=Players:FindFirstChild("__NAME__")
local function hrp() local c=lp.Character return c and c:FindFirstChild("HumanoidRootPart") end
local function ff(c) return c and c:FindFirstChild("ForceField")~=nil end
if not target then print("player not found") return end
local tc=target.Character;if not tc or not tc:FindFirstChild("HumanoidRootPart") then print("target has no character") return end
if not tc:GetAttribute("Hostile") then print("can't arrest "..target.Name..": not hostile") return end
local neutral=Teams:FindFirstChild("Neutral") or Teams:FindFirstChild("Civilian")
local function change(name)
  local rf=RS.Remotes.RequestTeamChange
  if name=="Neutral" then if neutral then rf:InvokeServer(neutral,1) end return true end
  local jn=(name=="Guards") and "Guards" or "Inmates";local jt=Teams:FindFirstChild(jn);if not jt then return false end
  local n=0
  repeat n=n+1;rf:InvokeServer(neutral,1);rf:InvokeServer(jt,1);task.wait(0.1) until (lp.Team and lp.Team.Name==jn) or n>=40
  if not (lp.Team and lp.Team.Name==jn) then print("couldn't join "..jn) return false end
  if name=="Criminals" then
    task.wait(0.1);local h=hrp();if h then local og=h.CFrame;h.CFrame=CFrame.new(-975,108,2071)
      local t0=os.clock();repeat task.wait() until (lp.Team and lp.Team.Name=="Criminals" and not ff(lp.Character)) or os.clock()-t0>10
      if h.Parent then h.CFrame=og end end
  end
  return true
end
local orig=(lp.Team and lp.Team.Name) or "Inmates"
print("arresting "..target.Name.."...")
if orig~="Guards" then
  if not change("Guards") then return end
  local t0=os.clock();repeat task.wait(0.1) until (lp:FindFirstChild("Backpack") and lp.Backpack:FindFirstChild("Handcuffs")) or os.clock()-t0>10
end
tc=target.Character;local th=tc and tc:FindFirstChild("HumanoidRootPart");local hp=hrp();local my=lp.Character
if not th or not hp or not my then print("character missing") return end
if ff(tc) then local t0=os.clock();repeat task.wait(0.1) until not ff(tc) or os.clock()-t0>20 or target.Parent~=Players end
if target.Parent~=Players then return end
local ogCf=hp.CFrame
for _,v in ipairs(my:GetChildren()) do if v:IsA("Tool") then v.Parent=lp.Backpack end end
if not my:FindFirstChild("Handcuffs") then local c=lp.Backpack:FindFirstChild("Handcuffs");if not c then print("no handcuffs") return end c.Parent=my end
for _=1,10 do
  pcall(function() RS.Remotes.ArrestPlayer:InvokeServer(target,1) end)
  if hp.Parent and th.Parent then hp.CFrame=th.CFrame end
  task.wait()
end
if orig~="Guards" then change(orig);local t0=os.clock();repeat task.wait() until hrp() or os.clock()-t0>10 end
local nh=hrp();if nh then nh.CFrame=ogCf end
print("arrest finished: "..target.Name)`,
};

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
    const query = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: redirectFor(req),
      scope: "identify guilds.members.read connections", response_type: "code", state });
    return { url: `https://discord.com/oauth2/authorize?${query}` };
  }
  if (p === "/api/login/verify" && m === "POST") {
    const { code, state } = await readBody(req), t = pending.get(state);
    if (!t || t.expires < Date.now() || state !== cookie(req, "rs")) fail(400, "That sign-in expired. Start again.");
    pending.delete(state); // one use only
    const { access_token } = await discord(`${API}/oauth2/token`, { method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code: String(code), redirect_uri: redirectFor(req),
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
    u.username = user.username; u.role = role; u.admin = admin; u.access = found.access; save();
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
    const g = await gameCheck(id, b.place, b.universe); br.supported = g.ok; br.prison = isPrisonLife(b.place, b.universe);
    if (!g.ok) return { jobs: [], supported: false, reason: g.reason }; // nothing runs in a game that was not added
    const jobs = br.jobs; br.jobs = []; return { jobs, supported: true };
  }
  if (p === "/api/bridge/out" && m === "POST") { // from the game
    const b = await readBody(req), id = bridgeOwner(req, b), br = bridgeOf(id);
    for (const line of (Array.isArray(b.lines) ? b.lines : []).slice(0, 50))
      br.out.push({ n: ++br.seq, job: Number(b.job) || 0, kind: ["ok", "err"].includes(b.kind) ? b.kind : "", msg: String(line).slice(0, 400) });
    if (br.out.length > 200) br.out.splice(0, br.out.length - 200);
    return { ok: true };
  }

  if (p === "/api/bridge/players" && m === "POST") { // from the game: who is in the server
    const b = await readBody(req), id = bridgeOwner(req, b), br = bridgeOf(id);
    br.seen = Date.now();
    if (!br.supported) return { ok: true }; // not an added game
    br.players = (Array.isArray(b.players) ? b.players : []).slice(0, 80).map((x) => ({
      name: String(x.name || "").slice(0, 20), display: String(x.display || "").slice(0, 30), id: Number(x.id) || 0,
      hp: Math.max(0, Math.round(Number(x.hp) || 0)), team: String(x.team || "").slice(0, 20) })).filter((x) => /^\w{3,20}$/.test(x.name));
    br.playersAt = Date.now();
    return { ok: true };
  }

  if (p === "/api/freekey/tasks" && m === "GET") { // free plan: the steps to finish for a key
    const t = fkSess.get(url.searchParams.get("token") || "");
    return { tasks: db.tasks.map(({ id, label }) => ({ id, label })), done: t ? [...t.done] : [], wait: FK_WAIT, purchase: PURCHASE_URL };
  }
  if (p === "/api/freekey/open" && m === "POST") {
    const b = await readBody(req), task = db.tasks.find((x) => x.id === String(b.task));
    if (!task) fail(404, "No such step.");
    for (const [k, v] of fkSess) if (Date.now() - v.at > 3600000) fkSess.delete(k);
    if (fkSess.size > 5000) fail(429, "Busy. Try again later.");
    let tok = String(b.token || ""), t = fkSess.get(tok);
    if (!t) { tok = token(); t = { open: {}, done: new Set(), at: Date.now() }; fkSess.set(tok, t); }
    t.open[task.id] = Date.now();
    return { token: tok, url: task.url, wait: FK_WAIT };
  }
  if (p === "/api/freekey/done" && m === "POST") {
    const b = await readBody(req), t = fkSess.get(String(b.token || "")), id = String(b.task);
    if (!t || !t.open[id]) fail(400, "Open the step first.");
    const left = FK_WAIT * 1000 - (Date.now() - t.open[id]);
    if (left > 0) fail(400, `Give it ${Math.ceil(left / 1000)} more seconds.`);
    t.done.add(id); return { done: [...t.done] };
  }
  if (p === "/api/freekey/claim" && m === "POST") {
    const b = await readBody(req), tok = String(b.token || ""), t = fkSess.get(tok), ip = ipOf(req);
    if (!db.tasks.length) fail(400, "The free key steps are not set up yet.");
    if (!t || !db.tasks.every((x) => t.done.has(x.id))) fail(400, "Finish every step first.");
    const recent = (fkClaims.get(ip) || []).filter((x) => x > Date.now() - TRIAL_MS);
    if (recent.length >= 5) fail(429, "Too many free keys from this connection. Try again later.");
    fkClaims.set(ip, [...recent, Date.now()]); fkSess.delete(tok);
    for (const [k, v] of Object.entries(db.freekeys)) if (v.expires < Date.now() - 86400000) delete db.freekeys[k];
    const part = () => crypto.randomBytes(3).toString("hex").toUpperCase(), key = `AU-FREE-${part()}-${part()}`;
    db.freekeys[key] = { expires: Date.now() + TRIAL_MS, owner: null }; save();
    return { key, expires: db.freekeys[key].expires };
  }

  const s = await session(req); // everything below needs a signed-in group member
  const admin = () => s.admin || fail(403, "Admins only.");
  if (p === "/api/me") return me(s);
  if (p === "/api/redeem" && m === "POST") { // a paid key from /generatekey, or a free 12-hour key from the Get started page
    const key = String((await readBody(req)).key || "").trim().toUpperCase(), fk = db.freekeys[key];
    if (db.keys[s.id] && db.keys[s.id] === key) { db.redeemed[s.id] = key; save(); return me(s); }
    if (fk && fk.expires > Date.now() && (!fk.owner || fk.owner === s.id)) {
      if (planOf(s) === "paid") fail(400, "You already have the paid plan.");
      fk.owner = s.id; db.trials[s.id] = { key, expires: fk.expires }; save(); return me(s);
    }
    fail(400, fk && fk.expires <= Date.now() ? "That free key has expired. Get a new one on the Get started page."
      : fk ? "That key is already used by another account." : "That key is not valid.");
  }
  const plan = planOf(s);
  if (plan === "none") fail(403, "Pick a plan on the Get started page first.");
  if (plan !== "paid" && (p.startsWith("/api/ctl/") || p === "/api/players" || p === "/api/act")) fail(403, "That is part of the paid plan.");
  if (p === "/api/roblox") { // details for the Whitelist page
    const r = db.users[s.id].roblox;
    if (!r) return { linked: false };
    const get = (url) => fetch(url, { signal: AbortSignal.timeout(8000) }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const [info, thumb] = await Promise.all([get(`https://users.roblox.com/v1/users/${encodeURIComponent(r.id)}`),
      get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodeURIComponent(r.id)}&size=150x150&format=Png`)]);
    return { linked: true, id: r.id, name: info?.name || r.name, displayName: info?.displayName || r.name, created: info?.created || null,
      description: String(info?.description || "").slice(0, 300), avatar: thumb?.data?.[0]?.imageUrl || null,
      whitelisted: canBridge(s.id), role: s.role, hasKey: !!keyOf(s.id) };
  }
  if (p === "/api/library") return plan === "paid" ? { places: db.places, scripts: db.scripts } : { places: db.places.filter((x) => x.free), scripts: db.scripts.filter((x) => x.free) };
  if (p === "/api/name" && m === "POST") {
    db.users[s.id].displayName = String((await readBody(req)).name || "").trim().slice(0, 20) || s.username; save(); return me(s);
  }
  if (p === "/api/places" && (m === "POST" || m === "DELETE")) { // admins only: add a game, change its tag, or remove it
    admin(); const b = await readBody(req), id = String(b.id);
    if (!/^\d{1,19}$/.test(id)) fail(400, "Invalid Place ID.");
    if (m === "DELETE") db.places = db.places.filter((x) => x.id !== id);
    else {
      const have = db.places.find((x) => x.id === id), tag = String(b.tag || "").trim().slice(0, 24);
      if (have) { if ("tag" in b) have.tag = tag; if (typeof b.free === "boolean") have.free = b.free; }
      else db.places.push({ id, tag, free: !!b.free });
    }
    save(); return { ok: true };
  }
  if (p === "/api/scripts" && (m === "POST" || m === "DELETE")) {
    admin(); const b = await readBody(req), n = String(b.n || "").trim().slice(0, 40);
    if (m === "POST" && b.only) { // flip one script between free and paid
      const x = db.scripts.find((y) => y.n === n); if (!x) fail(404, "No such script."); x.free = !!b.free;
    } else if (m === "POST") {
      const code = String(b.s || "").slice(0, 20000);
      if (!n || !code.trim()) fail(400, "Add a name and the script.");
      if (db.scripts.some((x) => x.n === n)) fail(400, "That name is taken.");
      db.scripts.push({ n, c: String(b.c || "").trim().slice(0, 20) || "General", d: String(b.d || "").slice(0, 120), s: code, free: !!b.free });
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
    if (bridgeOf(s.id).supported === false && Date.now() - bridgeOf(s.id).seen < 8000) fail(409, NOT_SUPPORTED);
    const b = await readBody(req), code = String(b.code || "").slice(0, 60000), br = bridgeOf(s.id);
    if (!code.trim()) fail(400, "Type a script first.");
    if (plan !== "paid" && !db.scripts.some((x) => x.free && String(x.s).trim() === code.trim()))
      fail(403, "The free plan can only run the free scripts from the Script Hub. Load one there.");
    if (br.jobs.length >= 10) fail(429, "Too many scripts waiting. Is the game connected?");
    const job = { id: ++br.jobSeq, name: String(b.name || "script").slice(0, 40), code };
    br.jobs.push(job);
    return { id: job.id, online: Date.now() - br.seen < 8000 };
  }
  if (p === "/api/bridge") { // website reads status and output
    const br = bridgeOf(s.id), since = Number(url.searchParams.get("since")) || 0;
    return { online: Date.now() - br.seen < 8000, user: br.user, waiting: br.jobs.length, out: br.out.filter((o) => o.n > since), seq: br.seq };
  }
  if (p === "/api/players") { // website: the live player list from the game
    const br = bridgeOf(s.id), fresh = Date.now() - (br.playersAt || 0) < 15000;
    const online = Date.now() - br.seen < 8000;
    return { online, players: fresh ? br.players || [] : [], prison: online && !!br.prison }; // the Arrest button only shows while you are in Prison Life
  }
  if (p === "/api/act" && m === "POST") { // website -> game: a fixed set of actions on one player
    if (!canBridge(s.id)) fail(403, "Link Roblox in Discord and get your key first.");
    const b = await readBody(req), name = String(b.name || ""), action = String(b.action || ""), br = bridgeOf(s.id);
    if (!/^\w{3,20}$/.test(name)) fail(400, "Bad player name.");
    if (!ACTIONS[action]) fail(400, "Unknown action.");
    if (action === "arrest" && !br.prison) fail(409, "Arrest only works in Prison Life.");
    if (br.jobs.length >= 10) fail(429, "Too many actions waiting. Is the game connected?");
    br.jobs.push({ id: ++br.jobSeq, name: action, code: ACTIONS[action].split("__NAME__").join(name) });
    return { ok: true, online: Date.now() - br.seen < 8000 };
  }
  if (p === "/api/tasks") { // admin: the steps for the free key (watch, like, comment...)
    admin();
    if (m === "POST") {
      const b = await readBody(req), label = String(b.label || "").trim().slice(0, 50), link = String(b.url || "").trim();
      if (!label || !/^https:\/\/[^\s]{4,300}$/.test(link)) fail(400, "Add a name and an https link.");
      if (db.tasks.length >= 8) fail(400, "Eight steps is the most.");
      db.tasks.push({ id: crypto.randomBytes(4).toString("hex"), label, url: link }); save();
    } else if (m === "DELETE") { const b = await readBody(req); db.tasks = db.tasks.filter((x) => x.id !== String(b.id)); save(); }
    return { tasks: db.tasks };
  }
  if (p === "/api/game" || p === "/api/servers") return null; // signed in, let server.js answer
  fail(404, "Not found.");
}
module.exports = { siteHost, handle, issueKey, db, save, ready, ACCESS_ROLE_ID };
