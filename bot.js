// Discord slash command /generatekey (admins only). No packages needed.
const crypto = require("crypto");
const { issueKey } = require("./auth");
const APP_ID = process.env.DISCORD_CLIENT_ID || "1586303060932829349";
const GUILD_ID = process.env.DISCORD_GUILD_ID || "1586301206052081818";
const ADMIN_ROLE_ID = process.env.DISCORD_ADMIN_ROLE_ID;
const { DISCORD_BOT_TOKEN: TOKEN, DISCORD_PUBLIC_KEY: PUBLIC_KEY } = process.env;

async function register() {
  if (!TOKEN) return console.log("No DISCORD_BOT_TOKEN, so /generatekey is off.");
  const res = await fetch(`https://discord.com/api/v10/applications/${APP_ID}/guilds/${GUILD_ID}/commands`, {
    method: "PUT", headers: { authorization: `Bot ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify([{ name: "generatekey", description: "Make a license key for a member",
      default_member_permissions: "8", options: [{ type: 6, name: "user", description: "Who the key is for", required: true }] }]) });
  console.log(res.ok ? "/generatekey registered." : `Could not register /generatekey (${res.status}). Is the bot in the server?`);
}

function signed(req, raw) {
  try {
    const key = crypto.createPublicKey({ format: "der", type: "spki",
      key: Buffer.from("302a300506032b6570032100" + PUBLIC_KEY, "hex") });
    return crypto.verify(null, Buffer.from(req.headers["x-signature-timestamp"] + raw), key,
      Buffer.from(req.headers["x-signature-ed25519"], "hex"));
  } catch { return false; }
}

async function interactions(req, res) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 60000) return req.destroy(); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString();
  if (!signed(req, raw)) { res.writeHead(401); return res.end("Bad signature"); }
  const i = JSON.parse(raw);
  const send = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (i.type === 1) return send({ type: 1 }); // Discord's check ping
  const reply = (content) => send({ type: 4, data: { content, flags: 64 } }); // only the admin sees it
  const admin = i.guild_id === GUILD_ID && i.member &&
    ((BigInt(i.member.permissions) & 8n) !== 0n || i.member.roles.includes(ADMIN_ROLE_ID));
  if (!admin) return reply("Admins only.");
  if (i.data?.name !== "generatekey") return reply("Unknown command.");
  const userId = i.data.options[0].value;
  reply(`Key for <@${userId}>: \`${issueKey(userId)}\`\nThey can see it on their Account page.`);
}
module.exports = { register, interactions };
