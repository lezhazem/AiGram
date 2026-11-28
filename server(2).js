// Мессенджер: сервер без зависимостей (Node.js 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const VERSION = '2026.11.28-reports';
const PORT = process.env.PORT || 3000, ADMIN = 'lehaeh', DAY = 864e5;
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

let D = { docs: {}, auth: {}, phones: {}, sessions: {}, seen: {}, files: {} };
try { D = { ...D, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
catch (e) {
  if (e.code !== 'ENOENT') { // файл есть, но повреждён: не затираем его, а сохраняем копию
    try { fs.renameSync(FILE, FILE + '.broken-' + Date.now()); } catch {}
    console.error('data.json повреждён: создана пустая база, копия сохранена рядом (.broken-…)');
  }
}
const UP = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'), MAXMB = +process.env.MAX_UPLOAD_MB || 25;
try { fs.mkdirSync(UP, { recursive: true }); } catch {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(FILE + '.tmp', JSON.stringify(D), err => { if (!err) fs.rename(FILE + '.tmp', FILE, () => {}); }); } }, 2000);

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

// ---------- баны ----------
const banOf = un => { const u = col('users')[un], b = u && u.ban; return b && (!b.until || b.until > Date.now()) ? b : null; };
const leftText = ms => { const s = Math.max(1, Math.round(ms / 1000)); return s < 60 ? s + ' сек.' : s < 3600 ? Math.round(s / 60) + ' мин.' : s < 86400 ? Math.round(s / 3600) + ' ч.' : Math.round(s / 86400) + ' дн.'; };
function checkBan(me) {
  const b = banOf(me);
  if (b) fail(403, 'Вы забанены ' + (b.until ? '(осталось ' + leftText(b.until - Date.now()) + ')' : 'навсегда') + (b.reason ? '. Причина: ' + b.reason : ''));
}

// ---------- права ----------
const group = id => col('groups')[id];
const isMember = (gid, un) => !!col('members')[gid + '_' + un];
const priv = (un, name) => ((D.docs['data/users/' + un] || {})[name] || {}).list || [];
const blockedBy = (a, b) => priv(a, 'blocked').includes(b);   // a заблокировал b
const isContact = (owner, x) => priv(owner, 'contacts').includes(x);
function roomOk(me, room) {
  if (room.startsWith('dm:')) return room.slice(3).split(':').includes(me);
  if (room.startsWith('g:')) return isMember(room.slice(2), me);
  return true;
}
function canPin(me, room) {
  if (room.startsWith('dm:')) return roomOk(me, room);
  if (room.startsWith('g:')) return me === ADMIN || (group(room.slice(2)) || {}).owner === me;
  return me === ADMIN;
}
const snippet = o => o.text ? o.text.slice(0, 80) : o.photo ? '📷 Фото' : o.sticker ? o.sticker + ' Стикер' : o.media ? ({ voice: '🎤 Голосовое', video: '🎬 Видео', file: '📎 ' + (o.media.name || 'Файл') }[o.media.kind] || '') : '';
function canRead(me, c, id, d) {
  if (c === 'chat' || c === 'reactions' || c === 'pins') return roomOk(me, d.room);
  if (c === 'reports') return me === ADMIN;
  if (c === 'statuses') return !blockedBy(d.un, me);
  if (c.startsWith('data/users/')) return c === 'data/users/' + me;
  return true;
}
const PUBLIC = ['chat', 'users', 'reads', 'photos', 'statuses', 'groups', 'members', 'follows', 'reactions', 'pins', 'reports'];
const okColl = (me, c) => PUBLIC.includes(c) || c === 'data/users/' + me;

function write(me, c, id, data, isAdd) {
  if (c !== 'reads' && !c.startsWith('data/users/')) checkBan(me);
  const old = col(c)[id];
  data = data && typeof data === 'object' ? data : {};
  let out;
  if (c === 'chat') {
    if (old) fail(403, 'Сообщения нельзя менять');
    const room = str(data.room, 80), text = str(data.text, 2000), photo = data.photo ? str(data.photo, 40) : undefined;
    const sticker = data.sticker ? str(data.sticker, 16) : undefined;
    let media;
    if (data.media && data.media.id) {
      const f = D.files[str(data.media.id, 40)];
      if (!f || f.un !== me) fail(400, 'Файл не найден');
      media = { id: f.id, kind: f.kind, name: f.name, size: f.size, type: f.type, dur: f.dur };
    }
    if (!text && !photo && !sticker && !media) fail(400, 'Пустое сообщение');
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
    if (sticker) out.sticker = sticker;
    if (media) out.media = media;
    if (data.reply && data.reply.id) { const o = col('chat')[str(data.reply.id, 40)]; if (o && o.room === room) out.reply = { id: str(data.reply.id, 40), un: o.un, text: snippet(o) }; }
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
    if (o.ban) out.ban = o.ban;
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
  } else if (c === 'reports') {
    if (!isAdd || old) fail(403, 'Нельзя');
    const target = str(data.target, 20).toLowerCase(), reason = str(data.reason, 300).trim();
    if (!col('users')[target] || target === me) fail(400, 'Некорректная жалоба');
    if (target === ADMIN) fail(400, 'Жалобы на администратора не принимаются');
    if (reason.length < 3) fail(400, 'Опишите причину (минимум 3 символа)');
    const now = Date.now(), own = Object.values(col('reports')).filter(r => r.from === me);
    if (own.some(r => r.target === target && now - r.ts < 600000)) fail(429, 'Вы уже отправили жалобу на этого человека, подождите немного');
    if (own.filter(r => now - r.ts < 3600000).length >= 10) fail(429, 'Слишком много жалоб, попробуйте позже');
    out = { from: me, target, reason, ts: now };
    const m = data.mid && col('chat')[str(data.mid, 40)];
    if (m && m.un === target && roomOk(me, m.room)) { out.mid = str(data.mid, 40); out.room = m.room; out.snippet = snippet(m); }
  } else if (c === 'reactions') {
    const mid = id.split('~')[0], m = col('chat')[mid];
    if (id !== mid + '~' + me || !m || !roomOk(me, m.room)) fail(403, 'Нельзя');
    const emoji = str(data.emoji, 16); if (!emoji) fail(400, 'Пустая реакция');
    out = { mid, un: me, emoji, room: m.room, ts: Date.now() };
  } else if (c === 'pins') {
    const mid = str(data.mid, 40), m = col('chat')[mid];
    if (!m || m.room !== id || !canPin(me, id)) fail(403, 'Вы не можете закреплять сообщения здесь');
    out = { room: id, mid, un: m.un, text: snippet(m), by: me, ts: Date.now() };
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
  else if (c === 'reports') ok = me === ADMIN;
  else if (c === 'reactions') ok = d.un === me;
  else if (c === 'pins') ok = canPin(me, id);
  else if (c === 'data/users/' + me) ok = true;
  if (!ok) fail(403, 'Нельзя удалить');
  delete col(c)[id]; dirty = true; notify(c);
  if (c === 'chat') {
    Object.keys(col('reactions')).filter(k => k.startsWith(id + '~')).forEach(k => delete col('reactions')[k]);
    const pn = col('pins')[d.room]; if (pn && pn.mid === id) delete col('pins')[d.room];
    if (d.media && D.files[d.media.id]) { fs.unlink(path.join(UP, d.media.id), () => {}); delete D.files[d.media.id]; }
    notify('reactions'); notify('pins');
  }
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
      if (cs.includes(s.coll) || (['chat', 'reactions', 'pins'].includes(s.coll) && (cs.includes('members') || cs.includes('groups'))) || (s.coll === 'presence' && cs.includes('users'))) push(cl, sid, s);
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
  if (p === '/api/version') return send(res, 200, { v: VERSION });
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
  if (p === '/api/ban' || p === '/api/unban') {
    if (me !== ADMIN) fail(403, 'Только администратор');
    const b = await body(req), un = str(b.un, 20).toLowerCase(), u = col('users')[un];
    if (!u) fail(404, 'Пользователь не найден');
    if (un === ADMIN) fail(400, 'Нельзя забанить администратора');
    if (p === '/api/unban') delete u.ban;
    else { const ms = Math.max(0, Math.min(+b.ms || 0, 3.1536e11)); u.ban = { until: ms ? Date.now() + ms : 0, reason: str(b.reason, 200), by: me, ts: Date.now() }; }
    dirty = true; notify('users');
    return send(res, 200, { ban: u.ban || null });
  }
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

async function upload(req, res, url) {
  const token = (req.headers.authorization || '').replace('Bearer ', '') || url.searchParams.get('token') || '', me = D.sessions[token];
  if (!me || !D.auth[me]) { req.resume(); return send(res, 401, { error: 'Нужно войти' }); }
  if (req.method !== 'POST') return send(res, 405, { error: 'Нужен POST' });
  try { checkBan(me); } catch (e) { req.resume(); return send(res, 403, { error: e.message }); }
  const q = url.searchParams, kind = ['voice', 'video', 'file'].includes(q.get('kind')) ? q.get('kind') : 'file';
  const max = MAXMB * 1048576;
  if ((+req.headers['content-length'] || 0) > max) { req.resume(); return send(res, 413, { error: 'Файл слишком большой (максимум ' + MAXMB + ' МБ)' }); }
  const id = rid(), fp = path.join(UP, id), ws = fs.createWriteStream(fp); let size = 0, bad = false;
  req.on('data', d => { size += d.length; if (size > max && !bad) { bad = true; ws.destroy(); req.destroy(); fs.unlink(fp, () => {}); } });
  req.pipe(ws);
  ws.on('finish', () => {
    if (bad || !size) { fs.unlink(fp, () => {}); return send(res, 413, { error: 'Файл пустой или слишком большой' }); }
    D.files[id] = { id, un: me, kind, name: str(q.get('name'), 100) || 'file', type: str(q.get('type'), 100), size, dur: Math.min(+q.get('dur') || 0, 3600), ts: Date.now() };
    dirty = true; send(res, 200, { id });
  });
  ws.on('error', () => { if (!res.headersSent) send(res, 500, { error: 'Ошибка записи файла' }); });
}
function serveFile(req, res, url) {
  const id = url.pathname.slice('/api/file/'.length), f = D.files[id];
  const token = url.searchParams.get('t') || (req.headers.authorization || '').replace('Bearer ', '');
  if (!D.sessions[token]) { res.writeHead(401); return res.end(); }
  let st; try { st = fs.statSync(path.join(UP, id)); } catch { st = null; }
  if (!f || !st) { res.writeHead(404); return res.end(); }
  const ct = f.kind !== 'file' && /^(audio|video)\//.test(f.type) ? f.type : 'application/octet-stream';
  const h = { 'Content-Type': ct, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' };
  if (f.kind === 'file') h['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(f.name);
  let start = 0, end = st.size - 1, code = 200;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1] === '') { start = Math.max(0, st.size - +m[2]); } else { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], st.size - 1); }
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
    code = 206; h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
  }
  h['Content-Length'] = end - start + 1; res.writeHead(code, h);
  fs.createReadStream(path.join(UP, id), { start, end }).pipe(res);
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
      const ka = setInterval(() => { res.write(': ping\n\n'); D.seen[me] = Date.now(); dirty = true; }, 25000);
      req.on('close', () => { clearInterval(ka); if (clients[cid] && clients[cid].res === res) delete clients[cid]; D.seen[me] = Date.now(); dirty = true; notify('presence'); });
      return;
    }
    if (url.pathname === '/api/upload') return await upload(req, res, url);
    if (url.pathname.startsWith('/api/file/')) return serveFile(req, res, url);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(index()); }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (e instanceof HttpErr) return send(res, e.code, { error: e.message });
    console.error(e); send(res, 500, { error: 'Ошибка сервера' });
  }
}).listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));

// удаляем истёкшие статусы вместе с фото
setInterval(() => {
  const now = Date.now(), st = col('statuses');
  Object.entries(st).forEach(([id, s]) => { if (s.exp < now) { if (s.photo) delete col('photos')[s.photo]; delete st[id]; dirty = true; } });
  const used = new Set(Object.values(col('chat')).filter(m => m.media).map(m => m.media.id));
  Object.values(D.files).forEach(f => { if (!used.has(f.id) && now - f.ts > 3600000) { fs.unlink(path.join(UP, f.id), () => {}); delete D.files[f.id]; dirty = true; } });
  notify('statuses');
}, 3600000);
