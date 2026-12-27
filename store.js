// Tiny Redis client (GET/SET only, no packages). Used to keep the site's data across redeploys.
// Set REDIS_URL, for example the internal URL of a Render Key Value instance: redis://red-xxxx:6379
const net = require("net");
const tls = require("tls");
const URL_ = process.env.REDIS_URL;
const enabled = !!URL_;

function encode(args) {
  let out = `*${args.length}\r\n`;
  for (const a of args) { const b = Buffer.from(String(a)); out += `$${b.length}\r\n${b.toString("binary")}\r\n`; }
  return Buffer.from(out, "binary");
}

// parse one reply from buf starting at pos; returns [value, nextPos] or null if incomplete
function parse(buf, pos) {
  const eol = buf.indexOf("\r\n", pos);
  if (eol < 0) return null;
  const kind = String.fromCharCode(buf[pos]), line = buf.toString("utf8", pos + 1, eol);
  if (kind === "+") return [line, eol + 2];
  if (kind === "-") return [new Error(line), eol + 2];
  if (kind === ":") return [Number(line), eol + 2];
  if (kind === "$") {
    const len = Number(line);
    if (len < 0) return [null, eol + 2];
    if (buf.length < eol + 2 + len + 2) return null;
    return [buf.toString("utf8", eol + 2, eol + 2 + len), eol + 2 + len + 2];
  }
  return [new Error("unexpected reply"), eol + 2];
}

function run(commands) { // one connection per call keeps it simple and robust
  return new Promise((resolve, reject) => {
    const u = new URL(URL_);
    const cmds = [];
    if (u.password) cmds.push(u.username ? ["AUTH", decodeURIComponent(u.username), decodeURIComponent(u.password)] : ["AUTH", decodeURIComponent(u.password)]);
    cmds.push(...commands);
    const secure = u.protocol === "rediss:";
    const port = Number(u.port) || 6379;
    const sock = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
    let buf = Buffer.alloc(0), pos = 0; const replies = [];
    const done = (err) => { sock.destroy(); if (err) reject(err); else resolve(replies.slice(cmds.length - commands.length)); };
    sock.setTimeout(10000, () => done(new Error("redis timeout")));
    sock.on("error", done);
    sock.on(secure ? "secureConnect" : "connect", () => sock.write(Buffer.concat(cmds.map(encode))));
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const r = parse(buf, pos);
        if (!r) break;
        if (r[0] instanceof Error) return done(r[0]);
        replies.push(r[0]); pos = r[1];
        if (replies.length === cmds.length) return done();
      }
    });
  });
}

module.exports = {
  enabled,
  get: async (key) => (await run([["GET", key]]))[0],
  set: async (key, value) => { await run([["SET", key, value]]); },
};
