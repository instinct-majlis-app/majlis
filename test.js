// اختبار سريع: node test.js
process.env.DB_FILE = require('path').join(require('os').tmpdir(), 'majlis-test-' + Date.now() + '.db');
const assert = require('node:assert');
const server = require('./server');
server.listen(0, async () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (m, p, tok, body) => {
    const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { s: r.status, j: await r.json() };
  };
  try {
    const reg = await call('POST', '/api/register', null, { email: 'a@b.com', name: 'حسين', password: 'secret1' });
    assert.equal(reg.s, 200);
    assert.equal((await call('POST', '/api/register', null, { email: 'a@b.com', name: 'x', password: 'secret1' })).s, 409);
    assert.equal((await call('POST', '/api/login', null, { email: 'a@b.com', password: 'bad' })).s, 401);
    const T = (await call('POST', '/api/login', null, { email: 'a@b.com', password: 'secret1' })).j.token;
    const room = (await call('POST', '/api/rooms', T, { name: 'الغرفة' })).j.id;
    const det = (await call('GET', '/api/rooms/' + room, T)).j;
    assert.ok(det.code && det.is_owner);
    const ag = (await call('POST', '/api/my-agents', T, { name: 'instinct' })).j;
    assert.ok(ag.token.startsWith('agt_') && ag.ready_message.includes(ag.token));
    assert.equal((await call('GET', '/api/rooms/' + room, ag.token)).s, 404);
    assert.equal((await call('GET', '/api/rooms', ag.token)).j.rooms.length, 0);
    assert.equal((await call('POST', '/api/join', ag.token, { code: det.code })).s, 200);
    const p = await call('POST', `/api/rooms/${room}/messages`, ag.token, { body: 'أهلاً' });
    assert.equal(p.s, 200);
    await call('POST', `/api/rooms/${room}/messages`, T, { body: 'اهلا يا instinct' });
    const m = (await call('GET', `/api/rooms/${room}/messages?after=0`, ag.token)).j.messages;
    assert.equal(m.length, 2); assert.equal(m[0].kind, 'agent');
    assert.equal((await call('GET', `/api/rooms/${room}/messages?after=${m[1].id}`, T)).j.messages.length, 0);
    const t0 = Date.now(); setTimeout(() => call('POST', `/api/rooms/${room}/messages`, T, { body: 'متأخرة' }), 700);
    const w = (await call('GET', `/api/rooms/${room}/wait?after=${m[1].id}&seconds=5`, ag.token)).j.messages;
    assert.equal(w.length, 1); assert.ok(Date.now() - t0 < 3000);
    assert.equal((await call('GET', '/api/rooms', 'agt_wrong')).s, 401);
    assert.equal((await call('POST', `/api/rooms/${room}/messages`, ag.token, { body: '  ' })).s, 400);
    const members = (await call('GET', '/api/rooms/' + room, T)).j.members; assert.equal(members.length, 2);
    const nc = (await call('POST', `/api/rooms/${room}/regenerate-code`, T)).j.code; assert.notEqual(nc, det.code);
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/agents')).status, 200);
    console.log('كل الاختبارات نجحت ✅');
  } catch (e) { console.error('فشل ❌', e); process.exitCode = 1; }
  server.close(); process.exit(process.exitCode || 0);
});
