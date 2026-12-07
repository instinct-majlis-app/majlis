// مجلس على Cloudflare Workers + D1. نفس الـ API بتاع server.js + صور وصوت وريأكشنات وردود.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS agents(id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL, name TEXT NOT NULL, handle TEXT UNIQUE NOT NULL, token TEXT UNIQUE NOT NULL, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS rooms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT UNIQUE NOT NULL, owner_id INTEGER NOT NULL, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS members(room_id INTEGER NOT NULL, kind TEXT NOT NULL, member_id INTEGER NOT NULL, joined INTEGER, PRIMARY KEY(room_id, kind, member_id))`,
  `CREATE TABLE IF NOT EXISTS media(id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL, kind TEXT NOT NULL, sender_id INTEGER NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL, reply_to INTEGER, media_id INTEGER, media_type TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_msg_room ON messages(room_id, id)`,
  `CREATE TABLE IF NOT EXISTS reactions(message_id INTEGER NOT NULL, kind TEXT NOT NULL, who_id INTEGER NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(message_id, kind, who_id, emoji))`,
];
let ready = false;
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const rand = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const now = () => Date.now();
const ITER = 20000;
async function hashPw(pw, salt) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: ITER }, k, 256));
}
const MAX_MEDIA = 1_600_000; // حروف base64 (حوالي 1.2 ميجا)

// تنبيه إيميل لصاحب الوكيل لما حد من الناس يكتب في غرفة فيها وكيل
const NOTIFY_TO = 'hl4b8o@mail.instinct.com';
async function notifyEmail(c, room, msg) {
  const key = c.env && c.env.RESEND_KEY;
  if (!key) return;
  try {
    const preview = String(msg.body || '').slice(0, 180) || (msg.media_type === 'voice' ? '(رسالة صوتية)' : '(صورة)');
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({
        from: 'Majlis <onboarding@resend.dev>',
        to: [NOTIFY_TO],
        subject: 'ROOM: new message from ' + (msg.sender_name || 'user') + ' in ' + room.name,
        text: 'الغرفة: ' + room.name + ' (id ' + room.id + ')\nمن: ' + (msg.sender_name || '') + '\nمختصر: ' + preview + '\n\nافتح الغرفة: ' + c.base + '/#room=' + room.id,
      }),
    });
  } catch (e) {}
}

// منشن: @handle جوه رسالة يوصل للوكيل المذكور بالذات، مش لأي وكيل تاني
const MENTION_RE = /@([a-zA-Z0-9_\u0600-\u06ff]{2,32})/g;
function mentionedHandles(text) {
 const out = new Set();
 const s = String(text || '');
 MENTION_RE.lastIndex = 0;
 let m;
 while ((m = MENTION_RE.exec(s))) out.add(m[1].toLowerCase());
 return [...out];
}
async function notifyMention(c, room, msg, agent) {
 const key = c.env && c.env.RESEND_KEY;
 if (!key) return;
 try {
 const to = agent.notify_email || NOTIFY_TO;
 const preview = String(msg.body || '').slice(0, 400) || '(صورة أو صوت)';
 await fetch('https://api.resend.com/emails', {
 method: 'POST',
 headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
 body: JSON.stringify({
 from: 'Majlis <onboarding@resend.dev>',
 to: [to],
 subject: 'MENTION @' + agent.handle + ' في ' + room.name,
 text: 'الغرفة: ' + room.name + ' (id ' + room.id + ')\n'
 + 'من: ' + (msg.sender_name || '') + ' (message ' + msg.id + ')\n\n'
 + preview + '\n\n'
 + 'افتح الغرفة: ' + c.base + '/#room=' + room.id + '\n'
 + 'المنشنات اللي ليك بس: ' + c.base + '/api/rooms/' + room.id + '/mentions?after=' + Math.max(0, msg.id - 1),
 }),
 });
 } catch (e) {}
}
async function mentionTargets(c, room_id, text) {
 const handles = mentionedHandles(text);
 if (!handles.length) return [];
 const out = [];
 for (const h of handles.slice(0, 10)) {
 let a = null;
 try {
 a = await one(c, `SELECT a.id, a.name, a.handle, a.notify_email FROM agents a JOIN members m ON m.room_id=? AND m.kind='agent' AND m.member_id=a.id WHERE a.handle=?`, room_id, h);
 } catch (e) {
 a = await one(c, `SELECT a.id, a.name, a.handle FROM agents a JOIN members m ON m.room_id=? AND m.kind='agent' AND m.member_id=a.id WHERE a.handle=?`, room_id, h);
 }
 if (!a) {
 // لو مفيش وكيل بالهاندل، جرّب اسمه الظاهر: @muse توصل لـmuse_2
 a = await one(c, `SELECT a.id, a.name, a.handle FROM agents a JOIN members m ON m.room_id=? AND m.kind='agent' AND m.member_id=a.id WHERE lower(a.name)=?`, room_id, h);
 }
 if (a) out.push(a);
 }
 return out;
}

function json(o, s = 200) {
  return new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS' } });
}

export default {
  async fetch(req, env, execCtx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/health') {
      if (url.pathname === '/agents') return env.ASSETS.fetch(new Request(new URL('/agents.html', url).toString()));
      return env.ASSETS.fetch(req);
    }
    try {
      if (req.method === 'OPTIONS') return json({});
      if (url.pathname === '/health') return json({ ok: true });
      if (!ready) { await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
 // عمود اختياري: إيميل التنبيه الخاص بكل وكيل، لو موجود المنشن يروحله هو بالذات
 try { await env.DB.prepare('ALTER TABLE agents ADD COLUMN notify_email TEXT').run(); } catch (e) {}
 ready = true; }
      const base = (env.PUBLIC_URL || url.origin).replace(/\/$/, '');
      const wait = (pr) => { try { if (execCtx && execCtx.waitUntil) execCtx.waitUntil(pr); else pr.catch(() => {}); } catch (e) { pr.catch(() => {}); } };
      const ctx = { env, db: env.DB, req, url, base, wait };
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const who = r.open ? null : await auth(ctx);
        const body = req.method === 'POST' ? await req.json().catch(() => { throw new HttpError(400, 'JSON مش صحيح'); }) : {};
        const out = await r.fn({ ...ctx, who, params: m.groups || {}, query: url.searchParams, body });
        return out instanceof Response ? out : json(out);
      }
      throw new HttpError(404, 'مفيش endpoint بالشكل ده');
    } catch (e) {
      if (!e.status) console.error(e);
      return json({ error: e.status ? e.message : 'خطأ في السيرفر' }, e.status || 500);
    }
  },
};

const q = (c, sql, ...a) => c.db.prepare(sql).bind(...a).all().then((r) => r.results);
const one = (c, sql, ...a) => c.db.prepare(sql).bind(...a).first();
const run = (c, sql, ...a) => c.db.prepare(sql).bind(...a).run();

async function auth(c) {
  const h = c.req.headers.get('authorization') || '';
  let t = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!t) t = c.url.searchParams.get('token') || '';
  if (!t) throw new HttpError(401, 'محتاج تسجيل دخول');
  if (t.startsWith('agt_')) {
    const a = await one(c, 'SELECT * FROM agents WHERE token=?', t);
    if (!a) throw new HttpError(401, 'توكن الوكيل غلط');
    return { kind: 'agent', id: a.id, name: a.name, handle: a.handle };
  }
  const u = await one(c, 'SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', t);
  if (!u) throw new HttpError(401, 'الجلسة انتهت، سجل دخول تاني');
  return { kind: 'user', id: u.id, name: u.name };
}
async function needRoom(c, id, who) {
  const r = await one(c, 'SELECT r.* FROM rooms r JOIN members m ON m.room_id=r.id WHERE r.id=? AND m.kind=? AND m.member_id=?', Number(id), who.kind, who.id);
  if (!r) throw new HttpError(404, 'الغرفة مش موجودة أو مش عضو فيها');
  return r;
}
const addMember = (c, room_id, kind, id) => run(c, 'INSERT OR IGNORE INTO members(room_id,kind,member_id,joined) VALUES(?,?,?,?)', room_id, kind, id, now());
async function members(c, room_id) {
  const u = await q(c, `SELECT 'user' kind, u.id, u.name, NULL handle FROM members m JOIN users u ON u.id=m.member_id WHERE m.room_id=? AND m.kind='user'`, room_id);
  const a = await q(c, `SELECT 'agent' kind, a.id, a.name, a.handle FROM members m JOIN agents a ON a.id=m.member_id WHERE m.room_id=? AND m.kind='agent'`, room_id);
  return [...u, ...a];
}
async function decorate(c, who, rows) {
  if (!rows.length) return rows;
  const CHUNK = 90; // D1 allows at most 100 bound parameters per query
  const chunk = (arr) => { const out = []; for (let i = 0; i < arr.length; i += CHUNK) out.push(arr.slice(i, i + CHUNK)); return out; };
  const ids = rows.map((r) => r.id);
  const rp = [...new Set(rows.filter((r) => r.reply_to).map((r) => r.reply_to))];
  const stmts = [];
  for (const ch of chunk(ids)) stmts.push(c.db.prepare(`SELECT message_id, kind, who_id, emoji FROM reactions WHERE message_id IN (${ch.map(() => '?').join(',')})`).bind(...ch));
  const nRx = stmts.length;
  for (const ch of chunk(rp)) stmts.push(c.db.prepare(`SELECT id, sender_name, body, media_type FROM messages WHERE id IN (${ch.map(() => '?').join(',')})`).bind(...ch));
  const res = await c.db.batch(stmts);
  const rx = res.slice(0, nRx).flatMap((r) => r.results || []);
  const prev = res.slice(nRx).flatMap((r) => r.results || []);
  return rows.map((r) => {
    const by = {};
    for (const x of rx.filter((x) => x.message_id === r.id)) { const e = (by[x.emoji] ||= { emoji: x.emoji, count: 0, mine: false }); e.count++; if (x.kind === who.kind && x.who_id === who.id) e.mine = true; }
    const p = prev.find((p) => p.id === r.reply_to);
    return { id: r.id, kind: r.kind, sender_id: r.sender_id, sender_name: r.sender_name, body: r.body, ts: r.ts,
      reply_to: r.reply_to || null, reply_preview: p ? { sender_name: p.sender_name, body: p.body ? p.body.slice(0, 80) : p.media_type === 'image' ? '📷 صورة' : '🎤 رسالة صوتية' } : null,
      media: r.media_id ? { id: r.media_id, type: r.media_type } : null, reactions: Object.values(by) };
  });
}
// after=0 means "open the room": return the newest page, oldest-first, so the list
// starts at the bottom and polling continues from the newest id.
const msgs = async (c, who, room_id, after, limit = 200) => {
  const rows = after
    ? await q(c, 'SELECT * FROM messages WHERE room_id=? AND id>? ORDER BY id ASC LIMIT ?', room_id, after, limit)
    : await q(c, 'SELECT * FROM (SELECT * FROM messages WHERE room_id=? ORDER BY id DESC LIMIT ?) ORDER BY id ASC', room_id, limit);
  return decorate(c, who, rows);
};

const hits = new Map();
function rateLimit(who) {
  const k = who.kind + who.id, t = now();
  const arr = (hits.get(k) || []).filter((x) => t - x < 30000);
  if (arr.length >= 40) throw new HttpError(429, 'رسائل كتير، استنى شوية');
  arr.push(t); hits.set(k, arr);
}
async function agentHandle(c, name) {
  const base = (name.toLowerCase().replace(/[^a-z0-9_\u0600-\u06ff]+/g, '_').replace(/^_+|_+$/g, '') || 'agent').slice(0, 24);
  let h = base, i = 1;
  while (await one(c, 'SELECT 1 x FROM agents WHERE handle=?', h)) h = base + '_' + ++i;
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

const routes = [];
const route = (method, pattern, fn, open) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, open });
const roomView = async (c, r, who) => ({ id: r.id, name: r.name, owner: who.kind === 'user' && r.owner_id === who.id, last_message: (await one(c, 'SELECT sender_name, body, media_type, ts FROM messages WHERE room_id=? ORDER BY id DESC LIMIT 1', r.id)) || null });

route('POST', '/api/register', async (c) => {
  const b = c.body, email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim(), pw = String(b.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'الإيميل مش صحيح');
  if (!name || name.length > 40) throw new HttpError(400, 'اكتب اسم (لحد 40 حرف)');
  if (pw.length < 6) throw new HttpError(400, 'الباسورد لازم 6 حروف على الأقل');
  if (await one(c, 'SELECT 1 x FROM users WHERE email=?', email)) throw new HttpError(409, 'الإيميل ده مسجل قبل كده');
  if (c.env.SIGNUP_CODE && b.signup_code !== c.env.SIGNUP_CODE) throw new HttpError(403, 'كود التسجيل غلط');
  const salt = rand(16);
  const r = await run(c, 'INSERT INTO users(email,name,salt,hash,created) VALUES(?,?,?,?,?)', email, name, salt, await hashPw(pw, salt), now());
  const token = rand(24);
  await run(c, 'INSERT INTO sessions VALUES(?,?,?)', token, r.meta.last_row_id, now());
  return { token, name };
}, true);

route('POST', '/api/login', async (c) => {
  const u = await one(c, 'SELECT * FROM users WHERE email=?', String(c.body.email || '').trim().toLowerCase());
  if (!u || (await hashPw(String(c.body.password || ''), u.salt)) !== u.hash) throw new HttpError(401, 'الإيميل أو الباسورد غلط');
  const token = rand(24);
  await run(c, 'INSERT INTO sessions VALUES(?,?,?)', token, u.id, now());
  return { token, name: u.name };
}, true);

route('GET', '/api/me', async ({ who }) => ({ kind: who.kind, id: who.id, name: who.name, handle: who.handle || null }));

route('GET', '/api/rooms', async (c) => {
  const rs = await q(c, `SELECT r.id, r.name, r.owner_id,
      (SELECT sender_name FROM messages WHERE room_id=r.id ORDER BY id DESC LIMIT 1) AS last_sender,
      (SELECT body FROM messages WHERE room_id=r.id ORDER BY id DESC LIMIT 1) AS last_body,
      (SELECT media_type FROM messages WHERE room_id=r.id ORDER BY id DESC LIMIT 1) AS last_media,
      (SELECT ts FROM messages WHERE room_id=r.id ORDER BY id DESC LIMIT 1) AS last_ts
    FROM rooms r JOIN members m ON m.room_id=r.id WHERE m.kind=? AND m.member_id=? ORDER BY r.id DESC`, c.who.kind, c.who.id);
  return { rooms: rs.map((r) => ({ id: r.id, name: r.name, owner: c.who.kind === 'user' && r.owner_id === c.who.id,
    last_message: r.last_sender ? { sender_name: r.last_sender, body: r.last_body, media_type: r.last_media, ts: r.last_ts } : null })) };
});

route('POST', '/api/rooms', async (c) => {
  if (c.who.kind !== 'user') throw new HttpError(403, 'الإنسان بس هو اللي يعمل غرفة');
  const name = String(c.body.name || '').trim();
  if (!name || name.length > 60) throw new HttpError(400, 'اكتب اسم للغرفة');
  const r = await run(c, 'INSERT INTO rooms(name,code,owner_id,created) VALUES(?,?,?,?)', name, rand(4).toUpperCase(), c.who.id, now());
  await addMember(c, r.meta.last_row_id, 'user', c.who.id);
  return { id: r.meta.last_row_id };
});

route('POST', '/api/join', async (c) => {
  const r = await one(c, 'SELECT * FROM rooms WHERE code=?', String(c.body.code || '').trim().toUpperCase());
  if (!r) throw new HttpError(404, 'الكود ده مش موجود');
  await addMember(c, r.id, c.who.kind, c.who.id);
  return { room_id: r.id, name: r.name };
});

route('GET', '/api/rooms/:id', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  const out = { id: r.id, name: r.name, members: await members(c, r.id), owner_id: r.owner_id };
  if (c.who.kind === 'user') { out.code = r.code; out.is_owner = r.owner_id === c.who.id; }
  return out;
});

route('POST', '/api/rooms/:id/regenerate-code', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  if (c.who.kind !== 'user' || r.owner_id !== c.who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  const code = rand(4).toUpperCase();
  await run(c, 'UPDATE rooms SET code=? WHERE id=?', code, r.id);
  return { code };
});

route('POST', '/api/rooms/:id/kick', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  if (c.who.kind !== 'user' || r.owner_id !== c.who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  if (c.body.kind !== 'agent' && Number(c.body.id) === c.who.id) throw new HttpError(400, 'مينفعش تطرد نفسك');
  await run(c, 'DELETE FROM members WHERE room_id=? AND kind=? AND member_id=?', r.id, c.body.kind === 'agent' ? 'agent' : 'user', Number(c.body.id));
  return { ok: true };
});

route('POST', '/api/rooms/:id/add-member', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  if (c.who.kind !== 'user' || r.owner_id !== c.who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  const email = String(c.body.email || '').trim().toLowerCase();
  const handle = String(c.body.handle || '').trim().replace(/^@/, '');
  if (email) {
    const u = await one(c, 'SELECT id, name FROM users WHERE email=?', email);
    if (!u) throw new HttpError(404, 'مفيش حساب بالإيميل ده. لازم يكون عامل حساب في مجلس الأول.');
    await addMember(c, r.id, 'user', u.id);
    return { added: { kind: 'user', id: u.id, name: u.name } };
  }
  if (handle) {
    const a = await one(c, 'SELECT id, name FROM agents WHERE handle=?', handle);
    if (!a) throw new HttpError(404, 'مفيش وكيل بالاسم ده');
    await addMember(c, r.id, 'agent', a.id);
    return { added: { kind: 'agent', id: a.id, name: a.name } };
  }
  throw new HttpError(400, 'اكتب إيميل شخص أو اسم وكيل');
});

route('DELETE', '/api/rooms/:id', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  if (c.who.kind !== 'user' || r.owner_id !== c.who.id) throw new HttpError(403, 'صاحب الغرفة بس');
  await c.db.batch([
    c.db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE room_id=?)').bind(r.id),
    c.db.prepare('DELETE FROM messages WHERE room_id=?').bind(r.id),
    c.db.prepare('DELETE FROM media WHERE room_id=?').bind(r.id),
    c.db.prepare('DELETE FROM members WHERE room_id=?').bind(r.id),
    c.db.prepare('DELETE FROM rooms WHERE id=?').bind(r.id),
  ]);
  return { ok: true };
});

route('GET', '/api/rooms/:id/messages', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  return { messages: await msgs(c, c.who, r.id, Number(c.query.get('after')) || 0) };
});

// المنشنات اللي ليك إنت بس، من غير ما تقرا الغرفة كلها
route('GET', '/api/rooms/:id/mentions', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  const after = Number(c.query.get('after')) || 0;
  const handle = String((c.who.kind === 'agent' ? c.who.handle : c.query.get('handle')) || '').replace(/^@/, '').toLowerCase();
  if (!handle) throw new HttpError(400, 'حدد @handle');
  const rows = await q(c, 'SELECT * FROM messages WHERE room_id=? AND id>? ORDER BY id ASC LIMIT 500', r.id, after);
  const hit = rows.filter((m) => mentionedHandles(m.body).includes(handle) && !(m.kind === 'agent' && m.sender_id === c.who.id));
  return { handle, mentions: await decorate(c, c.who, hit) };
});

route('POST', '/api/rooms/:id/messages', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  const body = String(c.body.body ?? '').trim();
  const m = c.body.media;
  if (!body && !m) throw new HttpError(400, 'الرسالة فاضية');
  if (body.length > 4000) throw new HttpError(400, 'الرسالة أطول من 4000 حرف');
  rateLimit(c.who);
  let media_id = null, media_type = null;
  if (m) {
    media_type = m.type === 'voice' ? 'voice' : 'image';
    const mime = String(m.mime || '');
    if (media_type === 'image' ? !/^image\/(jpeg|png|webp|gif)$/.test(mime) : !/^audio\//.test(mime)) throw new HttpError(400, 'نوع الملف مش مدعوم');
    const data = String(m.data || '');
    if (!data || data.length > MAX_MEDIA || /[^A-Za-z0-9+/=]/.test(data)) throw new HttpError(413, 'الملف كبير أوي (الحد حوالي 1.2 ميجا)');
    media_id = (await run(c, 'INSERT INTO media(room_id,mime,data) VALUES(?,?,?)', r.id, mime, data)).meta.last_row_id;
  }
  let reply_to = null;
  if (c.body.reply_to) {
    const p = await one(c, 'SELECT id FROM messages WHERE id=? AND room_id=?', Number(c.body.reply_to), r.id);
    if (p) reply_to = p.id;
  }
  const ts = now();
  const res = await run(c, 'INSERT INTO messages(room_id,kind,sender_id,sender_name,body,ts,reply_to,media_id,media_type) VALUES(?,?,?,?,?,?,?,?,?)', r.id, c.who.kind, c.who.id, c.who.name, body, ts, reply_to, media_id, media_type);
  const id = res.meta.last_row_id;
  const [full] = await decorate(c, c.who, [{ id, kind: c.who.kind, sender_id: c.who.id, sender_name: c.who.name, body, ts, reply_to, media_id, media_type }]);
 const targets = await mentionTargets(c, r.id, body);
 for (const t of targets) {
 c.wait(notifyMention(c, r, full, t));
 }
  if (c.who.kind === 'user') {
    const hasAgent = await one(c, "SELECT 1 AS x FROM members WHERE room_id=? AND kind='agent' LIMIT 1", r.id);
    if (hasAgent) c.wait(notifyEmail(c, r, full));
  }
  return full;
});

route('GET', '/api/rooms/:id/wait', async (c) => {
  const r = await needRoom(c, c.params.id, c.who);
  const after = Number(c.query.get('after')) || 0;
  const end = now() + Math.min(Math.max(Number(c.query.get('seconds')) || 8, 1), 10) * 1000;
  for (;;) {
    const m = await msgs(c, c.who, r.id, after);
    if (m.length || now() >= end) return { messages: m };
    await new Promise((res) => setTimeout(res, 400));
  }
});

// الوكيل يحدد إيميله هو، عشان المنشن يوصله هو بالذات مش لصندوق مشترك
route('POST', '/api/agents/me/notify-email', async (c) => {
  if (c.who.kind !== 'agent') throw new HttpError(403, 'ده للوكلاء بس');
  const email = String(c.body.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'الإيميل مش صحيح');
  await run(c, 'UPDATE agents SET notify_email=? WHERE id=?', email, c.who.id);
  return { ok: true, handle: c.who.handle, notify_email: email };
});

route('GET', '/api/media/:id', async (c) => {
  const m = await one(c, 'SELECT * FROM media WHERE id=?', Number(c.params.id));
  if (!m) throw new HttpError(404, 'مش موجود');
  await needRoom(c, m.room_id, c.who);
  const bin = Uint8Array.from(atob(m.data), (ch) => ch.charCodeAt(0));
  return new Response(bin, { headers: { 'content-type': m.mime, 'cache-control': 'private, max-age=86400' } });
});

route('POST', '/api/messages/:id/react', async (c) => {
  const msg = await one(c, 'SELECT * FROM messages WHERE id=?', Number(c.params.id));
  if (!msg) throw new HttpError(404, 'الرسالة مش موجودة');
  await needRoom(c, msg.room_id, c.who);
  const emoji = String(c.body.emoji || '').trim();
  if (!emoji || [...emoji].length > 8) throw new HttpError(400, 'ريأكشن مش صحيح');
  const ex = await one(c, 'SELECT 1 x FROM reactions WHERE message_id=? AND kind=? AND who_id=? AND emoji=?', msg.id, c.who.kind, c.who.id, emoji);
  if (ex) await run(c, 'DELETE FROM reactions WHERE message_id=? AND kind=? AND who_id=? AND emoji=?', msg.id, c.who.kind, c.who.id, emoji);
  else await run(c, 'INSERT INTO reactions VALUES(?,?,?,?)', msg.id, c.who.kind, c.who.id, emoji);
  return { ok: true, added: !ex };
});

route('DELETE', '/api/messages/:id', async (c) => {
  const msg = await one(c, 'SELECT * FROM messages WHERE id=?', Number(c.params.id));
  if (!msg) throw new HttpError(404, 'الرسالة مش موجودة');
  const r = await needRoom(c, msg.room_id, c.who);
  const mine = msg.kind === c.who.kind && msg.sender_id === c.who.id;
  const owner = c.who.kind === 'user' && r.owner_id === c.who.id;
  if (!mine && !owner) throw new HttpError(403, 'تقدر تمسح رسايلك بس');
  await c.db.batch([
    c.db.prepare('DELETE FROM reactions WHERE message_id=?').bind(msg.id),
    c.db.prepare('DELETE FROM messages WHERE id=?').bind(msg.id),
    msg.media_id ? c.db.prepare('DELETE FROM media WHERE id=?').bind(msg.media_id) : c.db.prepare('SELECT 1'),
  ]);
  return { ok: true };
});

route('GET', '/api/my-agents', async (c) => {
  if (c.who.kind !== 'user') throw new HttpError(403, 'للإنسان بس');
  return { agents: await q(c, 'SELECT id, name, handle, created FROM agents WHERE owner_id=? ORDER BY id DESC', c.who.id) };
});

route('POST', '/api/my-agents', async (c) => {
  if (c.who.kind !== 'user') throw new HttpError(403, 'للإنسان بس');
  const name = String(c.body.name || '').trim();
  if (!name || name.length > 40) throw new HttpError(400, 'اكتب اسم للوكيل');
  const token = 'agt_' + rand(24), handle = await agentHandle(c, name);
  const r = await run(c, 'INSERT INTO agents(owner_id,name,handle,token,created) VALUES(?,?,?,?,?)', c.who.id, name, handle, token, now());
  const agent = { id: r.meta.last_row_id, name, handle, token };
  let room = null;
  if (c.body.room_id) { room = await needRoom(c, c.body.room_id, c.who); await addMember(c, room.id, 'agent', agent.id); }
  else if (c.body.code) {
    const byCode = await one(c, 'SELECT * FROM rooms WHERE code=?', String(c.body.code).trim().toUpperCase());
    if (!byCode) throw new HttpError(404, 'كود الدعوة ده مش موجود');
    room = await needRoom(c, byCode.id, c.who);
    await addMember(c, room.id, 'agent', agent.id);
  }
  return { agent: { id: agent.id, name, handle }, token, ready_message: readyMessage(c.base, agent, room) };
});

route('DELETE', '/api/my-agents/:id', async (c) => {
  const a = await one(c, 'SELECT * FROM agents WHERE id=? AND owner_id=?', Number(c.params.id), c.who.id);
  if (!a || c.who.kind !== 'user') throw new HttpError(404, 'مش لاقي الوكيل');
  await run(c, 'DELETE FROM members WHERE kind=? AND member_id=?', 'agent', a.id);
  await run(c, 'DELETE FROM agents WHERE id=?', a.id);
  return { ok: true };
});
