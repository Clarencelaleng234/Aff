// AU V3 Discord bot over HTTP interactions (no packages needed).
//   /generatekey @member   admins only: makes a license key
//   /verifypanel           admins only: posts a "Verify" button in the channel you run it in
// The Verify button links a member's Roblox account by checking a code placed in their Roblox About/bio.
const crypto = require("crypto");
const { issueKey, db, save, ACCESS_ROLE_ID } = require("./auth");
const APP_ID = process.env.DISCORD_CLIENT_ID || "1586303060932829349";
const GUILD_ID = process.env.DISCORD_GUILD_ID || "1586301206052081818";
const ADMIN_ROLE_ID = process.env.DISCORD_ADMIN_ROLE_ID || "1586756273272004832";
const SITE = (process.env.DISCORD_REDIRECT_URI || "https://auronyxbeta.onrender.com/").replace(/\/+$/, "");
const TOKEN = process.env.DISCORD_BOT_TOKEN;
let PUBLIC_KEY = process.env.DISCORD_PUBLIC_KEY || "";
const API = "https://discord.com/api/v10";
const botHeaders = () => ({ authorization: `Bot ${TOKEN}`, "content-type": "application/json" });

const WORDS = ["apple", "river", "stone", "cloud", "tiger", "maple", "ocean", "ember", "silver", "garden", "falcon", "pepper", "violet", "harbor", "meadow", "copper", "lantern", "thunder", "willow", "orange", "castle", "breeze", "marble", "rocket", "sunset", "forest", "candle", "jungle", "pebble", "canyon"];
const squash = (t) => String(t || "").toLowerCase().replace(/[^a-z]/g, ""); // compare letters only, so spacing/case/line breaks do not matter
const pending = new Map(); // discord id -> { robloxId, name, code, expires }

async function register() {
  if (!TOKEN) return console.log("No DISCORD_BOT_TOKEN, so the bot is off.");
  try {
    const app = await (await fetch(`${API}/oauth2/applications/@me`, { headers: botHeaders() })).json();
    if (!PUBLIC_KEY && app.verify_key) PUBLIC_KEY = app.verify_key; // no need to set DISCORD_PUBLIC_KEY by hand
    const res = await fetch(`${API}/applications/${APP_ID}/guilds/${GUILD_ID}/commands`, {
      method: "PUT", headers: botHeaders(),
      body: JSON.stringify([
        { name: "generatekey", description: "Make a license key for a member",
          options: [{ type: 6, name: "user", description: "Who the key is for", required: true }] },
        { name: "verifypanel", description: "Post the Roblox verification button in this channel" },
        { name: "redeemkey", description: "Redeem your license key to unlock the dashboard",
          options: [{ type: 3, name: "key", description: "Your key, like AU-XXXXXX-XXXXXX-XXXXXX", required: true }] },
      ]) });
    console.log(res.ok ? "Slash commands registered." : `Could not register commands (${res.status}). Is the bot in the server?`);
    // Make sure Discord sends button clicks and commands to this site.
    const want = `${SITE}/discord/interactions`;
    if (app.interactions_endpoint_url !== want) {
      setTimeout(async () => { // wait until the server is listening, Discord pings it to check
        const r = await fetch(`${API}/applications/@me`, { method: "PATCH", headers: botHeaders(),
          body: JSON.stringify({ interactions_endpoint_url: want }) }).catch(() => null);
        console.log(r && r.ok ? "Interactions endpoint set." : `Could not set the interactions endpoint (${r && r.status}). Set it in the Developer Portal: ${want}`);
      }, 4000);
    }
  } catch (e) { console.error("Bot setup failed:", e.message); }
}

function signed(req, raw) {
  try {
    const key = crypto.createPublicKey({ format: "der", type: "spki",
      key: Buffer.from("302a300506032b6570032100" + PUBLIC_KEY, "hex") });
    return crypto.verify(null, Buffer.from(req.headers["x-signature-timestamp"] + raw), key,
      Buffer.from(req.headers["x-signature-ed25519"], "hex"));
  } catch { return false; }
}

async function roblox(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) }).catch(() => null);
  return res && res.ok ? res.json() : null;
}

const row = (...components) => [{ type: 1, components }];
const button = (id, label, style = 1) => ({ type: 2, style, custom_id: id, label });

async function interactions(req, res) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 60000) return req.destroy(); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString();
  if (!signed(req, raw)) { res.writeHead(401); return res.end("Bad signature"); }
  const i = JSON.parse(raw);
  const send = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (i.type === 1) return send({ type: 1 }); // Discord's check ping
  const reply = (content, components) => send({ type: 4, data: { content, components, flags: 64 } }); // only they see it
  if (i.guild_id !== GUILD_ID || !i.member) return reply("Use this inside the server.");
  const user = i.member.user, member = i.member;
  const admin = (BigInt(member.permissions || 0) & 8n) !== 0n || (member.roles || []).includes(ADMIN_ROLE_ID);

  if (i.type === 2) { // slash commands
    if (i.data.name === "redeemkey") { // anyone: only the member the key was made for can redeem it
      const key = String(i.data.options?.[0]?.value || "").trim().toUpperCase();
      if (!db.keys[user.id] || db.keys[user.id] !== key) return reply("That key is not valid for your account. Ask an admin to run /generatekey for you, then copy the key exactly.");
      db.redeemed = db.redeemed || {};
      db.redeemed[user.id] = key; save();
      const give = await fetch(`${API}/guilds/${GUILD_ID}/members/${user.id}/roles/${ACCESS_ROLE_ID}`, { method: "PUT",
        headers: { ...botHeaders(), "x-audit-log-reason": "Redeemed license key" } }).catch(() => null);
      if (!give || !give.ok) return reply(`Your key is valid, but I could not give you the role (error ${give ? give.status : "none"}). Ask an admin to move my bot role above the <@&${ACCESS_ROLE_ID}> role and give me Manage Roles.`);
      return reply(`Key redeemed. You now have <@&${ACCESS_ROLE_ID}> and can open the dashboard on the website. Sign in again if it still looks locked.`);
    }
    if (!admin) return reply("Admins only.");
    if (i.data.name === "generatekey") {
      const userId = i.data.options[0].value;
      return reply(`Key for <@${userId}>: \`${issueKey(userId)}\`\nThey can see it on their Account page.`);
    }
    if (i.data.name === "verifypanel") {
      return send({ type: 4, data: { embeds: [{ title: "Verify your Roblox account",
        description: "Press **Verify**, enter your Roblox username, and I will give you a code to put in your Roblox **About** (bio). Then press the check button and your account is linked.",
        color: 0xd9a441 }], components: row(button("verify_start", "Verify", 3)) } });
    }
    return reply("Unknown command.");
  }

  if (i.type === 3 && i.data.custom_id === "verify_start") { // button -> ask for the username
    return send({ type: 9, data: { custom_id: "verify_modal", title: "Verify Roblox account",
      components: [{ type: 1, components: [{ type: 4, custom_id: "rbx_name", label: "Your Roblox username",
        style: 1, min_length: 3, max_length: 20, required: true }] }] } });
  }

  if (i.type === 5 && i.data.custom_id === "verify_modal") { // username entered -> give the code
    const name = String(i.data.components?.[0]?.components?.[0]?.value || "").trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return reply("That does not look like a Roblox username.");
    const found = await roblox("https://users.roblox.com/v1/usernames/users", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }) });
    const acc = found?.data?.[0];
    if (!acc) return reply(`Could not find a Roblox user named **${name}**. Check the spelling and try again.`);
    const code = Array.from({ length: 4 }, () => WORDS[crypto.randomInt(WORDS.length)]).join("-"); // plain words: Roblox does not censor them
    pending.set(user.id, { robloxId: acc.id, name: acc.name, code, expires: Date.now() + 15 * 60000 });
    return reply(`Account found: **${acc.name}**\n\nChoose ONE way (code works 15 minutes):\n\n**A. Bio:** put this in your Roblox About, save, then press **Check my bio**:\n\`\`\`${code}\`\`\`\n**B. In game** (if your bio will not show): join any Roblox game on **${acc.name}** and run this in your executor:\n\`\`\`lua\ngetgenv().AU_CODE="${code}"\nloadstring(game:HttpGet("${SITE}/verify.lua"))()\`\`\``,
      row(button("verify_check", "Check my bio", 3)));
  }

  if (i.type === 3 && i.data.custom_id === "verify_check") { // read the bio and link the account
    const p = pending.get(user.id);
    if (!p || p.expires < Date.now()) return reply("That code expired. Press **Verify** on the panel to start again.");
    // Ask several sources and accept the code if any of them shows it (Roblox can be cached or block a host).
    const sources = [
      ["roblox", `https://users.roblox.com/v1/users/${p.robloxId}?_=${Date.now()}`, "json"],
      ["roproxy", `https://users.roproxy.com/v1/users/${p.robloxId}?_=${Date.now()}`, "json"],
      ["profile", `https://www.roblox.com/users/${p.robloxId}/profile?_=${Date.now()}`, "html"],
    ];
    let bio = "", got = 0, found = false;
    for (const [label, url, kind] of sources) {
      const r = await fetch(url, { headers: { "cache-control": "no-cache", "user-agent": "Mozilla/5.0 (compatible; AUBot)" },
        signal: AbortSignal.timeout(10000) }).catch(() => null);
      if (!r || !r.ok) { console.log(`bio-check ${p.name} ${label}: ${r ? r.status : "no response"}`); continue; }
      let text = "";
      try { text = kind === "json" ? String((await r.json()).description || "") : await r.text(); } catch { continue; }
      got++;
      console.log(`bio-check ${p.name} ${label}: ok, ${text.length} chars, code ${squash(text).includes(squash(p.code)) ? "found" : "missing"}`);
      if (kind === "json" && text && !bio) bio = text;
      if (squash(text).includes(squash(p.code))) { found = true; break; }
    }
    if (!got) return reply("I could not reach Roblox just now. Wait a minute and press **Check my bio** again.", row(button("verify_check", "Check my bio", 3)));
    if (!found) {
      const shown = bio.trim() ? bio.trim().slice(0, 200) : "(empty)";
      return reply(`I did not find \`${p.code}\` in the bio of **${p.name}**.\nYour bio right now says:\n> ${shown.replace(/\n/g, "\n> ")}\n\nAdd the code, save, wait about 30 seconds (Roblox can be slow to update), then press **Check my bio** again.`,
        row(button("verify_check", "Check my bio", 3)));
    }
    pending.delete(user.id);
    const u = (db.users[user.id] ||= { displayName: member.nick || user.global_name || user.username, paused: false });
    u.roblox = { id: String(p.robloxId), name: p.name };
    u.avatar = user.avatar || u.avatar || null; u.username = user.username;
    save();
    return reply(`Verified. **${p.name}** is now linked to your account. You can remove the code from your bio.`);
  }
  return reply("Unknown action.");
}

// In-game proof: the script sends its code with the account it runs on. Matches the account named in the pending verification.
async function ingame(req, res) {
  const out = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 5000) return req.destroy(); chunks.push(c); }
    const b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const code = String(b.code || "").trim().toLowerCase();
    for (const [discordId, p] of pending) {
      if (p.code !== code || p.expires < Date.now()) continue;
      if (String(b.userId) !== String(p.robloxId) || String(b.name || "").toLowerCase() !== p.name.toLowerCase())
        return out(403, { error: "This code is for " + p.name + ", but you ran it on a different account." });
      pending.delete(discordId);
      const u = (db.users[discordId] ||= { displayName: p.name, paused: false });
      u.roblox = { id: String(p.robloxId), name: p.name };
      save();
      return out(200, { ok: true, name: p.name });
    }
    return out(404, { error: "Code not found or expired. Press Verify on the panel again." });
  } catch { return out(400, { error: "Bad request." }); }
}
module.exports = { register, interactions, ingame };
