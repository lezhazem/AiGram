
  // Мессенджер: сервер без зависимостей (Node.js 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000, ADMIN = 'lehaeh', DAY = 864e5;
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

let D = { docs: {}, auth: {}, phones: {}, sessions: {}, seen: {} };
try { D = { ...D, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE, JSON.stringify(D), () => {}); } }, 2000);

const col = n => D.docs[n] || (D.docs[n] = {});
const rid = () => crypto.randomBytes(8).toString('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const phHash = d => crypto.createHash('sha256').update('ph:' + d).digest('hex');
const normPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); return d.length >= 10 && d.length <= 15 ? d : null; };
const isPhone = v => /^\+?[\d\s()\-]{10,}$/.test(v);
const UN = /^[a-z][a-z0-9_]{2,19}$/;
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fail = (code, msg) => { throw new HttpErr(code, msg); };

// ---------- права ----------
const group = id => col('groups')[id];
const isMember = (gid, un) => !!col('members')[gid + '_' + un];
const priv = (un, name) => ((D.docs['data/users/' + un] || {})[name] || {}).list || [];
const blockedBy = (a, b) => priv(a, 'blocked').includes(b);   // a заблокировал b
const isContact = (owner, x) => priv(owner, 'contacts').includes(x);
function canRead(me, c, id, d) {
  if (c === 'chat') {
    if (d.room.startsWith('dm:')) return d.room.slice(3).split(':').includes(me);
    if (d.room.startsWith('g:')) return isMember(d.room.slice(2), me);
    return true;
  }
  if (c === 'statuses') return !blockedBy(d.un, me);
  if (c.startsWith('data/users/')) return c === 'data/users/' + me;
  return true;
}
const PUBLIC = ['chat', 'users', 'reads', 'photos', 'statuses', 'groups', 'members', 'follows'];
const okColl = (me, c) => PUBLIC.includes(c) || c === 'data/users/' + me;

function write(me, c, id, data, isAdd) {
  const old = col(c)[id];
  data = data && typeof data === 'object' ? data : {};
  let out;
  if (c === 'chat') {
    if (old) fail(403, 'Сообщения нельзя менять');
    const room = str(data.room, 80), text = str(data.text, 2000), photo = data.photo ? str(data.photo, 40) : undefined;
    if (!text && !photo) fail(400, 'Пустое сообщение');
    if (room.startsWith('dm:')) {
      const p = room.slice(3).split(':');
      if (p.length !== 2 || !p.includes(me) || !col('users')[p[0]] || !col('users')[p[1]]) fail(403, 'Нет доступа к чату');
      const other = p.find(x => x !== me) || me;
      if (other !== me) {
        if (blockedBy(other, me)) fail(403, 'Вы не можете написать этому пользователю');
        if (blockedBy(me, other)) fail(403, 'Вы заблокировали этого человека');
        const pol = col('users')[other].dmPolicy || 'all';
        if (pol === 'none') fail(403, 'Этот пользователь не принимает сообщения');
        if (pol === 'contacts' && !isContact(other, me)) fail(403, 'Этот пользователь принимает сообщения только от своих контактов');
      }
    } else if (room.startsWith('g:')) {
      if (!group(room.slice(2)) || !isMember(room.slice(2), me)) fail(403, 'Вы не в группе');
    } else if (room !== 'general') fail(400, 'Неизвестная комната');
    out = { room, un: me, text, ts: Date.now() }; if (photo) out.photo = photo;
  } else if (c === 'photos') {
    if (old) fail(403, 'Нельзя менять');
    if (typeof data.data !== 'string' || !data.data.startsWith('data:image/') || data.data.length > 260000) fail(400, 'Некорректное фото');
    out = { data: data.data, un: me, ts: Date.now() };
  } else if (c === 'statuses') {
    if (old) fail(403, 'Нельзя менять');
    const now = Date.now(); out = { un: me, text: str(data.text, 200), ts: now, exp: now + DAY };
    if (data.photo) out.photo = str(data.photo, 40);
    if (!out.text && !out.photo) fail(400, 'Пустой статус');
  } else if (c === 'users') {
    if (id !== me) fail(403, 'Можно менять только свой профиль');
    const o = col('users')[me], nick = str(data.nick, 30).trim() || o.nick;
    out = {
      un: me, nick, bio: str(data.bio, 200), created: o.created, pwh: true, ph: !!(D.auth[me] && D.auth[me].phone),
      dmPolicy: ['all', 'contacts', 'none'].includes(data.dmPolicy) ? data.dmPolicy : (o.dmPolicy || 'all'),
      hideSeen: data.hideSeen === undefined ? !!o.hideSeen : !!data.hideSeen,
      showPhone: data.showPhone === undefined ? !!o.showPhone : !!data.showPhone
    };
    if (out.showPhone && D.auth[me] && D.auth[me].raw) out.phone = '+' + D.auth[me].raw;
    if (typeof data.av === 'string' && data.av.startsWith('data:image/') && data.av.length <= 40000) out.av = data.av;
  } else if (c === 'groups') {
    if (old) { if (old.owner !== me && me !== ADMIN) fail(403, 'Только владелец'); }
    else if (!/^[a-z0-9]{6,24}$/.test(id)) fail(400, 'Плохой id группы');
    const name = str(data.name, 40).trim() || (old && old.name); if (!name) fail(400, 'Нужно название');
    out = { id, name, desc: str(data.desc, 200), owner: old ? old.owner : me, ts: old ? old.ts : Date.now() };
  } else if (c === 'members') {
    const gid = id.split('_')[0], un = id.slice(gid.length + 1);
    if (un !== me || !group(gid)) fail(403, 'Нельзя');
    out = { gid, un, ts: Date.now() };
  } else if (c === 'follows') {
    const t = id.split('~')[1];
    if (id.split('~')[0] !== me || !t || t === me || !col('users')[t]) fail(403, 'Нельзя');
    out = { follower: me, target: t, ts: Date.now() };
  } else if (c === 'reads') {
    const peer = str(data.peer, 20);
    if (id !== me + '_' + peer) fail(403, 'Нельзя');
    out = { reader: me, peer, ts: Number(data.ts) || Date.now() };
  } else if (c === 'data/users/' + me) {
    if (JSON.stringify(data).length > 100000) fail(400, 'Слишком большие данные');
    out = data;
  } else fail(403, 'Запрещено');
  col(c)[id] = out; dirty = true; notify(c);
  if (c === 'users' || c.startsWith('data/users/')) { notify('presence'); notify('statuses'); }
  return out;
}
function remove(me, c, id) {
  const d = col(c)[id]; let ok = false;
  if (!d) return;
  if (c === 'chat') ok = d.un === me || me === ADMIN || (d.room.startsWith('g:') && (group(d.room.slice(2)) || {}).owner === me);
  else if (c === 'photos' || c === 'statuses') ok = d.un === me || (c === 'photos' && me === ADMIN);
  else if (c === 'groups') {
    ok = d.owner === me || me === ADMIN;
    if (ok) { Object.keys(col('members')).filter(k => k.startsWith(id + '_')).forEach(k => delete col('members')[k]); notify('members'); }
  } else if (c === 'members') ok = d.un === me || (group(d.gid) || {}).owner === me;
  else if (c === 'follows') ok = d.follower === me;
  else if (c === 'reads') ok = d.reader === me;
  else if (c === 'data/users/' + me) ok = true;
  if (!ok) fail(403, 'Нельзя удалить');
  delete col(c)[id]; dirty = true; notify(c);
  if (c.startsWith('data/users/')) { notify('presence'); notify('statuses'); }
}

// ---------- реальное время (SSE) ----------
const clients = {}, pend = new Set();
function snapshot(me, s) {
  if (s.coll === 'presence') {
    const on = new Set(Object.values(clients).map(x => x.me));
    return Object.keys(col('users')).map(u => {
      const hide = (col('users')[u].hideSeen && u !== me) || blockedBy(u, me);
      return { id: u, data: hide ? { hidden: true } : { online: on.has(u), seen: D.seen[u] || null } };
    });
  }
  let a = Object.entries(col(s.coll)).filter(([id, d]) => canRead(me, s.coll, id, d)).map(([id, data]) => ({ id, data }));
  if (s.ob) a.sort((x, y) => (x.data[s.ob] > y.data[s.ob] ? 1 : x.data[s.ob] < y.data[s.ob] ? -1 : 0) * (s.dir === 'desc' ? -1 : 1));
  return s.lim ? a.slice(0, s.lim) : a;
}
const push = (cl, sid, s) => cl.res.write('data: ' + JSON.stringify({ sid, docs: snapshot(cl.me, s) }) + '\n\n');
function notify(c) {
  pend.add(c);
  if (pend.size === 1) setTimeout(() => {
    const cs = [...pend]; pend.clear();
    Object.values(clients).forEach(cl => Object.entries(cl.subs).forEach(([sid, s]) => {
      if (cs.includes(s.coll) || (s.coll === 'chat' && (cs.includes('members') || cs.includes('groups'))) || (s.coll === 'presence' && cs.includes('users'))) push(cl, sid, s);
    }));
  }, 40);
}

// ---------- HTTP ----------
const fails = {};
function body(req) {
  return new Promise((res, rej) => {
    let s = ''; req.on('data', d => { s += d; if (s.length > 1.2e6) { rej(new HttpErr(413, 'Слишком большой запрос')); req.destroy(); } });
    req.on('end', () => { try { res(s ? JSON.parse(s) : {}); } catch { rej(new HttpErr(400, 'Плохой JSON')); } });
  });
}
const send = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
const newSession = un => { const t = crypto.randomBytes(24).toString('hex'); D.sessions[t] = un; dirty = true; return t; };

async function api(req, res, url) {
  const p = url.pathname;
  const token = (req.headers.authorization || '').replace('Bearer ', '') || url.searchParams.get('token') || '';
  const me = D.sessions[token];
  if (p === '/api/register') {
    const b = await body(req), un = str(b.un, 20).toLowerCase(), nick = str(b.nick, 30).trim(), ph = normPhone(b.phone), pw = str(b.pw, 100);
    if (!UN.test(un)) fail(400, 'Юзернейм: 3–20 символов, английские буквы, цифры и _, первая — буква');
    if (!nick) fail(400, 'Введите никнейм');
    if (!ph) fail(400, 'Введите номер в международном формате, например +79001234567');
    if (pw.length < 6) fail(400, 'Пароль: минимум 6 символов');
    if (D.auth[un]) fail(409, 'Этот юзернейм занят');
    if (D.phones[phHash(ph)]) fail(409, 'Этот номер уже зарегистрирован');
    const salt = crypto.randomBytes(16).toString('hex');
    D.auth[un] = { salt, hash: hashPw(pw, salt), phone: phHash(ph), raw: ph }; D.phones[phHash(ph)] = un;
    const prof = col('users')[un] = { un, nick, bio: '', created: Date.now(), pwh: true, ph: true, dmPolicy: 'all', hideSeen: false, showPhone: false };
    dirty = true; notify('users');
    return send(res, 200, { token: newSession(un), profile: prof });
  }
  if (p === '/api/login') {
    const b = await body(req), id = str(b.id, 40).trim().toLowerCase(), key = req.socket.remoteAddress + id;
    fails[key] = (fails[key] || []).filter(t => Date.now() - t < 6e5);
    if (fails[key].length >= 8) fail(429, 'Слишком много попыток, подождите 10 минут');
    let un = id; if (isPhone(id)) { const ph = normPhone(id); un = ph && D.phones[phHash(ph)]; }
    const a = un && D.auth[un];
    const good = a && crypto.timingSafeEqual(Buffer.from(hashPw(str(b.pw, 100), a.salt), 'hex'), Buffer.from(a.hash, 'hex'));
    if (!good) { fails[key].push(Date.now()); fail(401, 'Неверные данные для входа'); }
    return send(res, 200, { token: newSession(un), profile: col('users')[un] });
  }
  if (!me || !D.auth[me]) fail(401, 'Нужно войти');
  if (p === '/api/me') return send(res, 200, { profile: col('users')[me] });
  if (p === '/api/logout') { delete D.sessions[token]; dirty = true; return send(res, 200, {}); }
  if (p === '/api/password') {
    const b = await body(req), a = D.auth[me], pw = str(b.pw, 100);
    if (hashPw(str(b.old, 100), a.salt) !== a.hash) fail(403, 'Текущий пароль неверный');
    if (pw.length < 6) fail(400, 'Пароль: минимум 6 символов');
    a.salt = crypto.randomBytes(16).toString('hex'); a.hash = hashPw(pw, a.salt); dirty = true;
    return send(res, 200, {});
  }
  if (p === '/api/phone') {
    const b = await body(req), ph = normPhone(b.phone); if (!ph) fail(400, 'Введите номер в международном формате');
    const h = phHash(ph); if (D.phones[h] && D.phones[h] !== me) fail(409, 'Этот номер уже зарегистрирован');
    if (D.auth[me].phone) delete D.phones[D.auth[me].phone];
    D.auth[me].phone = h; D.auth[me].raw = ph; D.phones[h] = me; col('users')[me].ph = true; if (col('users')[me].showPhone) col('users')[me].phone = '+' + ph; else delete col('users')[me].phone; dirty = true; notify('users');
    return send(res, 200, {});
  }
  if (p === '/api/db') {
    const b = await body(req), c = str(b.coll, 60);
    if (!okColl(me, c)) fail(403, 'Запрещено');
    if (b.op === 'get') { const d = col(c)[str(b.id, 80)]; return send(res, 200, d && canRead(me, c, b.id, d) ? { exists: true, data: d } : { exists: false }); }
    if (b.op === 'add') { const id = rid(); write(me, c, id, b.data, true); return send(res, 200, { id }); }
    if (b.op === 'set') { write(me, c, str(b.id, 80), b.data); return send(res, 200, {}); }
    if (b.op === 'delete') { remove(me, c, str(b.id, 80)); return send(res, 200, {}); }
    fail(400, 'Неизвестная операция');
  }
  if (p === '/api/sub') {
    const b = await body(req), cl = clients[b.cid];
    if (!cl || cl.me !== me) fail(404, 'Нет потока');
    if (![...PUBLIC, 'presence'].includes(b.coll) || b.coll === 'photos') fail(403, 'Запрещено');
    const s = cl.subs[str(b.sid, 30)] = { coll: b.coll, ob: str(b.ob, 20), dir: b.dir, lim: Math.min(+b.lim || 1000, 3000) };
    push(cl, b.sid, s); return send(res, 200, {});
  }
  if (p === '/api/unsub') { const b = await body(req), cl = clients[b.cid]; if (cl && cl.me === me) delete cl.subs[b.sid]; return send(res, 200, {}); }
  fail(404, 'Не найдено');
}

const index = () => fs.readFileSync(path.join(__dirname, 'index.html'));
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    if (url.pathname === '/api/stream') {
      const me = D.sessions[url.searchParams.get('token')], cid = url.searchParams.get('cid');
      if (!me || !cid) return send(res, 401, { error: 'Нужно войти' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': ok\n\n'); clients[cid] = { res, me, subs: {} }; D.seen[me] = Date.now(); dirty = true; notify('presence');
  // Мессенджер: сервер без зависимостей (Node.js 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000, ADMIN = 'lehaeh', DAY = 864e5;
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

let D = { docs: {}, auth: {}, phones: {}, sessions: {}, seen: {} };
try { D = { ...D, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE, JSON.stringify(D), () => {}); } }, 2000);

const col = n => D.docs[n] || (D.docs[n] = {});
const rid = () => crypto.randomBytes(8).toString('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const phHash = d => crypto.createHash('sha256').update('ph:' + d).digest('hex');
const normPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); return d.length >= 10 && d.length <= 15 ? d : null; };
const isPhone = v => /^\+?[\d\s()\-]{10,}$/.test(v);
const UN = /^[a-z][a-z0-9_]{2,19}$/;
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fail = (code, msg) => { throw new HttpErr(code, msg); };

// ---------- права ----------
const group = id => col('groups')[id];
const isMember = (gid, un) => !!col('members')[gid + '_' + un];
const priv = (un, name) => ((D.docs['data/users/' + un] || {})[name] || {}).list || [];
const blockedBy = (a, b) => priv(a, 'blocked').includes(b);   // a заблокировал b
const isContact = (owner, x) => priv(owner, 'contacts').includes(x);
function canRead(me, c, id, d) {
  if (c === 'chat') {
    if (d.room.startsWith('dm:')) return d.room.slice(3).split(':').includes(me);
    if (d.room.startsWith('g:')) return isMember(d.room.slice(2), me);
    return true;
  }
  if (c === 'statuses') return !blockedBy(d.un, me);
  if (c.startsWith('data/users/')) return c === 'data/users/' + me;
  return true;
}
const PUBLIC = ['chat', 'users', 'reads', 'photos', 'statuses', 'groups', 'members', 'follows'];
const okColl = (me, c) => PUBLIC.includes(c) || c === 'data/users/' + me;

function write(me, c, id, data, isAdd) {
  const old = col(c)[id];
  data = data && typeof data === 'object' ? data : {};
  let out;
  if (c === 'chat') {
    if (old) fail(403, 'Сообщения нельзя менять');
    const room = str(data.room, 80), text = str(data.text, 2000), photo = data.photo ? str(data.photo, 40) : undefined;
    if (!text && !photo) fail(400, 'Пустое сообщение');
    if (room.startsWith('dm:')) {
      const p = room.slice(3).split(':');
      if (p.length !== 2 || !p.includes(me) || !col('users')[p[0]] || !col('users')[p[1]]) fail(403, 'Нет доступа к чату');
      const other = p.find(x => x !== me) || me;
      if (other !== me) {
        if (blockedBy(other, me)) fail(403, 'Вы не можете написать этому пользователю');
        if (blockedBy(me, other)) fail(403, 'Вы заблокировали этого человека');
        const pol = col('users')[other].dmPolicy || 'all';
        if (pol === 'none') fail(403, 'Этот пользователь не принимает сообщения');
        if (pol === 'contacts' && !isContact(other, me)) fail(403, 'Этот пользователь принимает сообщения только от своих контактов');
      }
    } else if (room.startsWith('g:')) {
      if (!group(room.slice(2)) || !isMember(room.slice(2), me)) fail(403, 'Вы не в группе');
    } else if (room !== 'general') fail(400, 'Неизвестная комната');
    out = { room, un: me, text, ts: Date.now() }; if (photo) out.photo = photo;
  } else if (c === 'photos') {
    if (old) fail(403, 'Нельзя менять');
    if (typeof data.data !== 'string' || !data.data.startsWith('data:image/') || data.data.length > 260000) fail(400, 'Некорректное фото');
    out = { data: data.data, un: me, ts: Date.now() };
  } else if (c === 'statuses') {
    if (old) fail(403, 'Нельзя менять');
    const now = Date.now(); out = { un: me, text: str(data.text, 200), ts: now, exp: now + DAY };
    if (data.photo) out.photo = str(data.photo, 40);
    if (!out.text && !out.photo) fail(400, 'Пустой статус');
  } else if (c === 'users') {
    if (id !== me) fail(403, 'Можно менять только свой профиль');
    const o = col('users')[me], nick = str(data.nick, 30).trim() || o.nick;
    out = {
      un: me, nick, bio: str(data.bio, 200), created: o.created, pwh: true, ph: !!(D.auth[me] && D.auth[me].phone),
      dmPolicy: ['all', 'contacts', 'none'].includes(data.dmPolicy) ? data.dmPolicy : (o.dmPolicy || 'all'),
      hideSeen: data.hideSeen === undefined ? !!o.hideSeen : !!data.hideSeen,
      showPhone: data.showPhone === undefined ? !!o.showPhone : !!data.showPhone
    };
    if (out.showPhone && D.auth[me] && D.auth[me].raw) out.phone = '+' + D.auth[me].raw;
    if (typeof data.av === 'string' && data.av.startsWith('data:image/') && data.av.length <= 40000) out.av = data.av;
  } else if (c === 'groups') {
    if (old) { if (old.owner !== me && me !== ADMIN) fail(403, 'Только владелец'); }
    else if (!/^[a-z0-9]{6,24}$/.test(id)) fail(400, 'Плохой id группы');
    const name = str(data.name, 40).trim() || (old && old.name); if (!name) fail(400, 'Нужно название');
    out = { id, name, desc: str(data.desc, 200), owner: old ? old.owner : me, ts: old ? old.ts : Date.now() };
  } else if (c === 'members') {
    const gid = id.split('_')[0], un = id.slice(gid.length + 1);
    if (un !== me || !group(gid)) fail(403, 'Нельзя');
    out = { gid, un, ts: Date.now() };
  } else if (c === 'follows') {
    const t = id.split('~')[1];
    if (id.split('~')[0] !== me || !t || t === me || !col('users')[t]) fail(403, 'Нельзя');
    out = { follower: me, target: t, ts: Date.now() };
  } else if (c === 'reads') {
    const peer = str(data.peer, 20);
    if (id !== me + '_' + peer) fail(403, 'Нельзя');
    out = { reader: me, peer, ts: Number(data.ts) || Date.now() };
  } else if (c === 'data/users/' + me) {
    if (JSON.stringify(data).length > 100000) fail(400, 'Слишком большие данные');
    out = data;
  } else fail(403, 'Запрещено');
  col(c)[id] = out; dirty = true; notify(c);
  if (c === 'users' || c.startsWith('data/users/')) { notify('presence'); notify('statuses'); }
  return out;
}
function remove(me, c, id) {
  const d = col(c)[id]; let ok = false;
  if (!d) return;
  if (c === 'chat') ok = d.un === me || me === ADMIN || (d.room.startsWith('g:') && (group(d.room.slice(2)) || {}).owner === me);
  else if (c === 'photos' || c === 'statuses') ok = d.un === me || (c === 'photos' && me === ADMIN);
  else if (c === 'groups') {
    ok = d.owner === me || me === ADMIN;
    if (ok) { Object.keys(col('members')).filter(k => k.startsWith(id + '_')).forEach(k => delete col('members')[k]); notify('members'); }
  } else if (c === 'members') ok = d.un === me || (group(d.gid) || {}).owner === me;
  else if (c === 'follows') ok = d.follower === me;
  else if (c === 'reads') ok = d.reader === me;
  else if (c === 'data/users/' + me) ok = true;
  if (!ok) fail(403, 'Нельзя удалить');
  delete col(c)[id]; dirty = true; notify(c);
  if (c.startsWith('data/users/')) { notify('presence'); notify('statuses'); }
}

// ---------- реальное время (SSE) ----------
const clients = {}, pend = new Set();
function snapshot(me, s) {
  if (s.coll === 'presence') {
    const on = new Set(Object.values(clients).map(x => x.me));
    return Object.keys(col('users')).map(u => {
      const hide = (col('users')[u].hideSeen && u !== me) || blockedBy(u, me);
      return { id: u, data: hide ? { hidden: true } : { online: on.has(u), seen: D.seen[u] || null } };
    });
  }
  let a = Object.entries(col(s.coll)).filter(([id, d]) => canRead(me, s.coll, id, d)).map(([id, data]) => ({ id, data }));
  if (s.ob) a.sort((x, y) => (x.data[s.ob] > y.data[s.ob] ? 1 : x.data[s.ob] < y.data[s.ob] ? -1 : 0) * (s.dir === 'desc' ? -1 : 1));
  return s.lim ? a.slice(0, s.lim) : a;
}
const push = (cl, sid, s) => cl.res.write('data: ' + JSON.stringify({ sid, docs: snapshot(cl.me, s) }) + '\n\n');
function notify(c) {
  pend.add(c);
  if (pend.size === 1) setTimeout(() => {
    const cs = [...pend]; pend.clear();
    Object.values(clients).forEach(cl => Object.entries(cl.subs).forEach(([sid, s]) => {
      if (cs.includes(s.coll) || (s.coll === 'chat' && (cs.includes('members') || cs.includes('groups'))) || (s.coll === 'presence' && cs.includes('users'))) push(cl, sid, s);
    }));
  }, 40);
}

// ---------- HTTP ----------
const fails = {};
function body(req) {
  return new Promise((res, rej) => {
    let s = ''; req.on('data', d => { s += d; if (s.length > 1.2e6) { rej(new HttpErr(413, 'Слишком большой запрос')); req.destroy(); } });
    req.on('end', () => { try { res(s ? JSON.parse(s) : {}); } catch { rej(new HttpErr(400, 'Плохой JSON')); } });
  });
}
const send = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
const newSession = un => { const t = crypto.randomBytes(24).toString('hex'); D.sessions[t] = un; dirty = true; return t; };

async function api(req, res, url) {
  const p = url.pathname;
  const token = (req.headers.authorization || '').replace('Bearer ', '') || url.searchParams.get('token') || '';
  const me = D.sessions[token];
  if (p === '/api/register') {
    const b = await body(req), un = str(b.un, 20).toLowerCase(), nick = str(b.nick, 30).trim(), ph = normPhone(b.phone), pw = str(b.pw, 100);
    if (!UN.test(un)) fail(400, 'Юзернейм: 3–20 символов, английские буквы, цифры и _, первая — буква');
    if (!nick) fail(400, 'Введите никнейм');
    if (!ph) fail(400, 'Введите номер в международном формате, например +79001234567');
    if (pw.length < 6) fail(400, 'Пароль: минимум 6 символов');
    if (D.auth[un]) fail(409, 'Этот юзернейм занят');
    if (D.phones[phHash(ph)]) fail(409, 'Этот номер уже зарегистрирован');
    const salt = crypto.randomBytes(16).toString('hex');
    D.auth[un] = { salt, hash: hashPw(pw, salt), phone: phHash(ph), raw: ph }; D.phones[phHash(ph)] = un;
    const prof = col('users')[un] = { un, nick, bio: '', created: Date.now(), pwh: true, ph: true, dmPolicy: 'all', hideSeen: false, showPhone: false };
    dirty = true; notify('users');
    return send(res, 200, { token: newSession(un), profile: prof });
  }
  if (p === '/api/login') {
    const b = await body(req), id = str(b.id, 40).trim().toLowerCase(), key = req.socket.remoteAddress + id;
    fails[key] = (fails[key] || []).filter(t => Date.now() - t < 6e5);
    if (fails[key].length >= 8) fail(429, 'Слишком много попыток, подождите 10 минут');
    let un = id; if (isPhone(id)) { const ph = normPhone(id); un = ph && D.phones[phHash(ph)]; }
    const a = un && D.auth[un];
    const good = a && crypto.timingSafeEqual(Buffer.from(hashPw(str(b.pw, 100), a.salt), 'hex'), Buffer.from(a.hash, 'hex'));
    if (!good) { fails[key].push(Date.now()); fail(401, 'Неверные данные для входа'); }
    return send(res, 200, { token: newSession(un), profile: col('users')[un] });
  }
  if (!me || !D.auth[me]) fail(401, 'Нужно войти');
  if (p === '/api/me') return send(res, 200, { profile: col('users')[me] });
  if (p === '/api/logout') { delete D.sessions[token]; dirty = true; return send(res, 200, {}); }
  if (p === '/api/password') {
    const b = await body(req), a = D.auth[me], pw = str(b.pw, 100);
    if (hashPw(str(b.old, 100), a.salt) !== a.hash) fail(403, 'Текущий пароль неверный');
    if (pw.length < 6) fail(400, 'Пароль: минимум 6 символов');
    a.salt = crypto.randomBytes(16).toString('hex'); a.hash = hashPw(pw, a.salt); dirty = true;
    return send(res, 200, {});
  }
  if (p === '/api/phone') {
    const b = await body(req), ph = normPhone(b.phone); if (!ph) fail(400, 'Введите номер в международном формате');
    const h = phHash(ph); if (D.phones[h] && D.phones[h] !== me) fail(409, 'Этот номер уже зарегистрирован');
    if (D.auth[me].phone) delete D.phones[D.auth[me].phone];
    D.auth[me].phone = h; D.auth[me].raw = ph; D.phones[h] = me; col('users')[me].ph = true; if (col('users')[me].showPhone) col('users')[me].phone = '+' + ph; else delete col('users')[me].phone; dirty = true; notify('users');
    return send(res, 200, {});
  }
  if (p === '/api/db') {
    const b = await body(req), c = str(b.coll, 60);
    if (!okColl(me, c)) fail(403, 'Запрещено');
    if (b.op === 'get') { const d = col(c)[str(b.id, 80)]; return send(res, 200, d && canRead(me, c, b.id, d) ? { exists: true, data: d } : { exists: false }); }
    if (b.op === 'add') { const id = rid(); write(me, c, id, b.data, true); return send(res, 200, { id }); }
    if (b.op === 'set') { write(me, c, str(b.id, 80), b.data); return send(res, 200, {}); }
    if (b.op === 'delete') { remove(me, c, str(b.id, 80)); return send(res, 200, {}); }
    fail(400, 'Неизвестная операция');
  }
  if (p === '/api/sub') {
    const b = await body(req), cl = clients[b.cid];
    if (!cl || cl.me !== me) fail(404, 'Нет потока');
    if (![...PUBLIC, 'presence'].includes(b.coll) || b.coll === 'photos') fail(403, 'Запрещено');
    const s = cl.subs[str(b.sid, 30)] = { coll: b.coll, ob: str(b.ob, 20), dir: b.dir, lim: Math.min(+b.lim || 1000, 3000) };
    push(cl, b.sid, s); return send(res, 200, {});
  }
  if (p === '/api/unsub') { const b = await body(req), cl = clients[b.cid]; if (cl && cl.me === me) delete cl.subs[b.sid]; return send(res, 200, {}); }
  fail(404, 'Не найдено');
}

const index = () => fs.readFileSync(path.join(__dirname, 'index.html'));
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    if (url.pathname === '/api/stream') {
      const me = D.sessions[url.searchParams.get('token')], cid = url.searchParams.get('cid');
      if (!me || !cid) return send(res, 401, { error: 'Нужно войти' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': ok\n\n'); clients[cid] = { res, me, subs: {} }; D.seen[me] = Date.now(); dirty = true; notify('presence');
