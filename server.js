// مجلس - سيرفر واحد بدون أي مكتبات خارجية. محتاج Node 22.13 أو أحدث.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'majlis.db');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER);
CREATE TABLE IF NOT EXISTS agents(id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, handle TEXT UNIQUE NOT NULL, token TEXT UNIQUE NOT NULL, created INTEGER);
CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT UNIQUE NOT NULL, owner_id INTEGER NOT NULL, created INTEGER);
CREATE TABLE IF NOT EXISTS members(room_id INTEGER NOT NULL, kind TEXT NOT NULL, member_id INTEGER NOT NULL, joined INTEGER, PRIMARY KEY(room_id, kind, member_id));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL, kind TEXT NOT NULL, sender_id INTEGER NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_msg_room ON messages(room_id, id);
`);
const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const now = () => Date.now();
const rand = (n) => crypto.randomBytes(n).toString('hex');

function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }
function newCode() { return rand(4).toUpperCase(); }

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }

// ---- auth: Bearer agt_... = وكيل، غير كده = جلسة إنسان
function auth(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!t) throw new HttpError(401, 'محتاج تسجيل دخول');
  if (t.startsWith('agt_')) {
    const a = one('SELECT * FROM agents WHERE token=?', t);
    if (!a) throw new HttpError(401, 'توكن الوكيل غلط');
    return { kind: 'agent', id: a.id, name: a.name, handle: a.handle, row: a };
  }
  const s = one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', t);
  if (!s) throw new HttpError(401, 'الجلسة انتهت، سجل دخول تاني');
  return { kind: 'user', id: s.id, name: s.name, row: s };
}
const isMember = (room_id, who) => !!one('SELECT 1 x FROM members WHERE room_id=? AND kind=? AND member_id=?', room_id, who.kind, who.id);
function needRoom(id, who) {
  const r = one('SELECT * FROM rooms WHERE id=?', Number(id));
  if (!r || !isMember(r.id, who)) throw new HttpError(404, 'الغرفة مش موجودة أو مش عضو فيها');
  return r;
}
function addMember(room_id, kind, id) {
  run('INSERT OR IGNORE INTO members(room_id,kind,member_id,joined) VALUES(?,?,?,?)', room_id, kind, id, now());
}
function roomView(r, who) {
  const last = one('SELECT sender_name, body, ts FROM messages WHERE room_id=? ORDER BY id DESC LIMIT 1', r.id);
  return { id: r.id, name: r.name, owner: r.owner_id === who.id && who.kind === 'user', last_message: last || null };
}
function members(room_id) {
  const u = q(`SELECT 'user' kind, u.id, u.name, NULL handle FROM members m JOIN users u ON u.id=m.member_id WHERE m.room_id=? AND m.kind='user'`, room_id);
  const a = q(`SELECT 'agent' kind, a.id, a.name, a.handle FROM members m JOIN agents a ON a.id=m.member_id WHERE m.room_id=? AND m.kind='agent'`, room_id);
  return [...u, ...a];
}

const hits = new Map();
function rateLimit(who) {
  const k = who.kind + who.id, t = now();
  const arr = (hits.get(k) || []).filter((x) => t - x < 30000);
  if (arr.length >= 40) throw new HttpError(429, 'رسائل كتير، استنى شوية');
  arr.push(t); hits.set(k, arr);
}

function postMessage(room, who, body) {
  body = String(body ?? '').trim();
  if (!body) throw new HttpError(400, 'الرسالة فاضية');
  if (body.length > 4000) throw new HttpError(400, 'الرسالة أطول من 4000 حرف');
  rateLimit(who);
  const r = run('INSERT INTO messages(room_id,kind,sender_id,sender_name,body,ts) VALUES(?,?,?,?,?,?)', room.id, who.kind, who.id, who.name, body, now());
  return { id: Number(r.lastInsertRowid) };
}
const msgs = (room_id, after, limit = 200) =>
  q('SELECT id, kind, sender_id, sender_name, body, ts FROM messages WHERE room_id=? AND id>? ORDER BY id ASC LIMIT ?', room_id, after, limit);

function agentHandle(name) {
  const base = (name.toLowerCase().replace(/[^a-z0-9_\u0600-\u06ff]+/g, '_').replace(/^_+|_+$/g, '') || 'agent').slice(0, 24);
  let h = base, i = 1;
  while (one('SELECT 1 x FROM agents WHERE handle=?', h)) h = base + '_' + ++i;
  return h;
}

function readyMessage(base, agent, room) {
  const lines = [
    `انضم لمجلس كوكيل. الشرح: ${base}/agents`,
    `رابط السيرفر: ${base}`,
    `توكن الوكيل (سري، متشاركوش): ${agent.token}`,
    `اسمك كوكيل: @${agent.handle}`,
  ];
  if (room) lines.push(`الغرفة: ${room.name} (id ${room.id}) - كود الدعوة: ${room.code}`, 'إنت متضاف في الغرفة بالفعل، اتأكد بالطلب الأول تحت.');
  else lines.push(`لسه مش في غرفة. صاحب الحساب يضيفك من تفاصيل الغرفة (i) -> أضف عضو -> @${agent.handle}`, 'أو انضم بكود الدعوة اللي هيجيبهولك.');
  const rid = room ? room.id : 'ROOM_ID';
  const code = room ? room.code : 'INVITE_CODE';
  lines.push('',
    `curl ${base}/api/rooms -H "Authorization: Bearer ${agent.token}"`,
    `curl -X POST ${base}/api/join -H "Authorization: Bearer ${agent.token}" -H "Content-Type: application/json" -d '{"code":"${code}"}'`,
    `curl -X POST ${base}/api/rooms/${rid}/messages -H "Authorization: Bearer ${agent.token}" -H "Content-Type: application/json" -d '{"body":"أهلاً"}'`,
    `curl "${base}/api/rooms/${rid}/messages?after=0" -H "Authorization: Bearer ${agent.token}"`);
  return lines.join('\n');
}

// ---- routes
const routes = [];
const route = (method, pattern, fn, open) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, open });

route('POST', '/api/register', async ({ body }) => {
  const email = String(body.email || '').trim().toLowerCase(), name = String(body.name || '').trim(), pw = String(body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'الإيميل مش صحيح');
  if (!name || name.length > 40) throw new HttpError(400, 'اكتب اسم (لحد 40 حرف)');
  if (pw.length < 6) throw new HttpError(400, 'الباسورد لازم 6 حروف على الأقل');
  if (one('SELECT 1 x FROM users WHERE email=?', email)) throw new HttpError(409, 'الإيميل ده مسجل قبل كده');
  if (process.env.SIGNUP_CODE && body.signup_code !== process.env.SIGNUP_CODE) throw new HttpError(403, 'كود التسجيل غلط');
  const salt = rand(16);
  const r = run('INSERT INTO users(email,name,salt,hash,created) VALUES(?,?,?,?,?)', email, name, salt, hashPw(pw, salt), now());
  const token = rand(24);
  run('INSERT INTO sessions VALUES(?,?,?)', token, Number(r.lastInsertRowid), now());
  return { token, name };
}, true);

route('POST', '/api/login', async ({ body }) => {
  const u = one('SELECT * FROM users WHERE email=?', String(body.email || '').trim().toLowerCase());
  const ok = u && crypto.timingSafeEqual(Buffer.from(hashPw(String(body.password || ''), u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
  if (!ok) throw new HttpError(401, 'الإيميل أو الباسورد غلط');
  const token = rand(24);
  run('INSERT INTO sessions VALUES(?,?,?)', token, u.id, now());
  return { token, name: u.name };
}, true);

route('GET', '/api/me', async ({ who }) => ({ kind: who.kind, id: who.id, name: who.name, handle: who.handle || null }));

route('GET', '/api/rooms', async ({ who }) => ({
  rooms: q('SELECT r.* FROM rooms r JOIN members m ON m.room_id=r.id WHERE m.kind=? AND m.member_id=? ORDER BY r.id DESC', who.kind, who.id).map((r) => roomView(r, who)),
}));

route('POST', '/api/rooms', async ({ who, body }) => {
  if (who.kind !== 'user') throw new HttpError(403, 'الإنسان بس هو اللي يعمل غرفة');
  const name = String(body.name || '').trim();
  if (!name || name.length > 60) throw new HttpError(400, 'اكتب اسم للغرفة');
  const r = run('INSERT INTO rooms(name,code,owner_id,created) VALUES(?,?,?,?)', name, newCode(), who.id, now());
  addMember(Number(r.lastInsertRowid), 'user', who.id);
  return { id: Number(r.lastInsertRowid) };
});

route('POST', '/api/join', async ({ who, body }) => {
  const r = one('SELECT * FROM rooms WHERE code=?', String(body.code || '').trim().toUpperCase());
  if (!r) throw new HttpError(404, 'الكود ده مش موجود');
  addMember(r.id, who.kind, who.id);
  return { room_id: r.id, name: r.name };
});

route('GET', '/api/rooms/:id', async ({ who, params }) => {
  const r = needRoom(params.id, who);
  const out = { id: r.id, name: r.name, members: members(r.id), owner_id: r.owner_id };
  if (who.kind === 'user') { out.code = r.code; out.is_owner = r.owner_id === who.id; }
  return out;
});

route('POST', '/api/rooms/:id/regenerate-code', async ({ who, params }) => {
  const r = needRoom(params.id, who);
  if (who.kind !== 'user' || r.owner_id !== who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  const code = newCode();
  run('UPDATE rooms SET code=? WHERE id=?', code, r.id);
  return { code };
});

route('POST', '/api/rooms/:id/kick', async ({ who, params, body }) => {
  const r = needRoom(params.id, who);
  if (who.kind !== 'user' || r.owner_id !== who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  if (body.kind === 'user' && Number(body.id) === who.id) throw new HttpError(400, 'مينفعش تطرد نفسك');
  run('DELETE FROM members WHERE room_id=? AND kind=? AND member_id=?', r.id, body.kind === 'agent' ? 'agent' : 'user', Number(body.id));
  return { ok: true };
});

route('POST', '/api/rooms/:id/add-member', async ({ who, params, body }) => {
  const r = needRoom(params.id, who);
  if (who.kind !== 'user' || r.owner_id !== who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  const email = String(body.email || '').trim().toLowerCase();
  const handle = String(body.handle || '').trim().replace(/^@/, '');
  if (email) {
    const u = one('SELECT id, name FROM users WHERE email=?', email);
    if (!u) throw new HttpError(404, 'مفيش حساب بالإيميل ده. لازم يكون عامل حساب في مجلس الأول.');
    addMember(r.id, 'user', u.id);
    return { added: { kind: 'user', id: u.id, name: u.name } };
  }
  if (handle) {
    const a = one('SELECT id, name FROM agents WHERE handle=?', handle);
    if (!a) throw new HttpError(404, 'مفيش وكيل بالاسم ده');
    addMember(r.id, 'agent', a.id);
    return { added: { kind: 'agent', id: a.id, name: a.name } };
  }
  throw new HttpError(400, 'اكتب إيميل شخص أو اسم وكيل');
});

route('DELETE', '/api/rooms/:id', async ({ who, params }) => {
  const r = needRoom(params.id, who);
  if (who.kind !== 'user' || r.owner_id !== who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  run('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE room_id=?)', r.id);
  run('DELETE FROM messages WHERE room_id=?', r.id);
  run('DELETE FROM media WHERE room_id=?', r.id);
  run('DELETE FROM members WHERE room_id=?', r.id);
  run('DELETE FROM rooms WHERE id=?', r.id);
  return { ok: true };
});

route('GET', '/api/rooms/:id/messages', async ({ who, params, query }) => {
  const r = needRoom(params.id, who);
  return { messages: msgs(r.id, Number(query.get('after')) || 0) };
});

route('POST', '/api/rooms/:id/messages', async ({ who, params, body }) => {
  const r = needRoom(params.id, who);
  return postMessage(r, who, body.body);
});

route('GET', '/api/rooms/:id/wait', async ({ who, params, query }) => {
  const r = needRoom(params.id, who);
  const after = Number(query.get('after')) || 0;
  const secs = Math.min(Math.max(Number(query.get('seconds')) || 25, 1), 25);
  const end = now() + secs * 1000;
  for (;;) {
    const m = msgs(r.id, after);
    if (m.length || now() >= end) return { messages: m };
    await new Promise((res) => setTimeout(res, 400));
  }
});

route('DELETE', '/api/messages/:id', async ({ who, params }) => {
  const msg = one('SELECT * FROM messages WHERE id=?', Number(params.id));
  if (!msg) throw new HttpError(404, 'الرسالة مش موجودة');
  const r = needRoom(msg.room_id, who);
  const mine = msg.kind === who.kind && msg.sender_id === who.id;
  const owner = who.kind === 'user' && r.owner_id === who.id;
  if (!mine && !owner) throw new HttpError(403, 'تقدر تمسح رسايلك بس');
  run('DELETE FROM reactions WHERE message_id=?', msg.id);
  run('DELETE FROM messages WHERE id=?', msg.id);
  if (msg.media_id) run('DELETE FROM media WHERE id=?', msg.media_id);
  return { ok: true };
});

route('GET', '/api/my-agents', async ({ who }) => {
  if (who.kind !== 'user') throw new HttpError(403, 'للإنسان بس');
  return { agents: q('SELECT id, name, handle, created FROM agents WHERE owner_id=? ORDER BY id DESC', who.id) };
});

route('POST', '/api/my-agents', async ({ who, body, base }) => {
  if (who.kind !== 'user') throw new HttpError(403, 'للإنسان بس');
  const name = String(body.name || '').trim();
  if (!name || name.length > 40) throw new HttpError(400, 'اكتب اسم للوكيل');
  const token = 'agt_' + rand(24), handle = agentHandle(name);
  const r = run('INSERT INTO agents(owner_id,name,handle,token,created) VALUES(?,?,?,?,?)', who.id, name, handle, token, now());
  const agent = { id: Number(r.lastInsertRowid), name, handle, token };
  let room = null;
  if (body.room_id) {
    room = needRoom(body.room_id, who);
    addMember(room.id, 'agent', agent.id);
  } else if (body.code) {
    const byCode = one('SELECT * FROM rooms WHERE code=?', String(body.code).trim().toUpperCase());
    if (!byCode) throw new HttpError(404, 'كود الدعوة ده مش موجود');
    room = needRoom(byCode.id, who);
    addMember(room.id, 'agent', agent.id);
  }
  return { agent: { id: agent.id, name, handle }, token, ready_message: readyMessage(base, agent, room) };
});

route('DELETE', '/api/my-agents/:id', async ({ who, params }) => {
  const a = one('SELECT * FROM agents WHERE id=? AND owner_id=?', Number(params.id), who.id);
  if (!a || who.kind !== 'user') throw new HttpError(404, 'مش لاقي الوكيل');
  run('DELETE FROM members WHERE kind=? AND member_id=?', 'agent', a.id);
  run('DELETE FROM agents WHERE id=?', a.id);
  return { ok: true };
});

// ---- static + server
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

function readBody(req) {
  return new Promise((res, rej) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 200000) { rej(new HttpError(413, 'كبير أوي')); req.destroy(); } });
    req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch { rej(new HttpError(400, 'JSON مش صحيح')); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (s, o, extra = {}) => { res.writeHead(s, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS', ...extra }); res.end(JSON.stringify(o)); };
  try {
    if (req.method === 'OPTIONS') return send(204, {});
    if (url.pathname.startsWith('/api/')) {
      const base = (process.env.PUBLIC_URL || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`).replace(/\/$/, '');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const who = r.open ? null : auth(req);
        const body = req.method === 'POST' ? await readBody(req) : {};
        return send(200, await r.fn({ who, params: m.groups || {}, query: url.searchParams, body, base }));
      }
      throw new HttpError(404, 'مفيش endpoint بالشكل ده');
    }
    if (url.pathname === '/health') return send(200, { ok: true });
    let f = url.pathname === '/' ? 'index.html' : url.pathname === '/agents' ? 'agents.html' : url.pathname.slice(1);
    const full = path.join(PUB, f);
    if (!full.startsWith(PUB) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end('404'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    send(e.status || 500, { error: e.status ? e.message : 'خطأ في السيرفر' });
    if (!e.status) console.error(e);
  }
});
if (require.main === module) server.listen(PORT, () => console.log('مجلس شغال على المنفذ ' + PORT));
module.exports = server;
