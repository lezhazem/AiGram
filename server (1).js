// Мессенджер: сервер без зависимостей (Node.js 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const VERSION = '2026.12.02-rename';
// Постоянное хранилище (бесплатно): Upstash Redis по REST. Если переменные не заданы, данные лежат в файле data.json.
const RURL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, ''), RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REMOTE = !!(RURL && RTOKEN);
const PORT = process.env.PORT || 3000, ADMIN = 'lehaeh', DAY = 864e5;
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

let D = { docs: {}, auth: {}, phones: {}, sessions: {}, seen: {}, files: {}, reserved: {}, game: {} };
try { D = { ...D, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
catch (e) {
  if (e.code !== 'ENOENT') { // файл есть, но повреждён: не затираем его, а сохраняем копию
    try { fs.renameSync(FILE, FILE + '.broken-' + Date.now()); } catch {}
    console.error('data.json повреждён: создана пустая база, копия сохранена рядом (.broken-…)');
  }
}
const UP = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'), MAXMB = +process.env.MAX_UPLOAD_MB || (REMOTE ? 5 : 25);
try { fs.mkdirSync(UP, { recursive: true }); } catch {}
let dirty = false;
const saveFile = () => fs.writeFile(FILE + '.tmp', JSON.stringify(D), err => { if (!err) fs.rename(FILE + '.tmp', FILE, () => {}); });

// ---------- Upstash (REST) ----------
async function rcmd(cmd) {
  const r = await fetch(RURL, { method: 'POST', headers: { Authorization: 'Bearer ' + RTOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
  return d.result;
}
async function rpipe(cmds) {
  const r = await fetch(RURL + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + RTOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !Array.isArray(d)) throw new Error((d && d.error) || 'HTTP ' + r.status);
  const bad = d.find(x => x.error); if (bad) throw new Error(bad.error);
}
const vol = k => k === 'msgr:v' || k.startsWith('msgr:g|');
let gameDirty = false;
const last = new Map(); let flushing = false; const sleep = ms => new Promise(r => setTimeout(r, ms));
function flat(withSeen) {
  const m = new Map();
  for (const [c, docs] of Object.entries(D.docs)) for (const [id, doc] of Object.entries(docs)) m.set('msgr:d|' + c + '|' + id, JSON.stringify(doc));
  for (const [u, a] of Object.entries(D.auth)) m.set('msgr:a|' + u, JSON.stringify(a));
  for (const [h, u] of Object.entries(D.phones)) m.set('msgr:p|' + h, u);
  for (const [t, u] of Object.entries(D.sessions)) m.set('msgr:s|' + t, u);
  for (const [i, f] of Object.entries(D.files)) m.set('msgr:f|' + i, JSON.stringify(f));
  for (const [u, r] of Object.entries(D.reserved || {})) m.set('msgr:r|' + u, JSON.stringify(r));
  if (withSeen) for (const [u, g] of Object.entries(D.game || {})) m.set('msgr:g|' + u, JSON.stringify(g));
  if (withSeen) m.set('msgr:v', JSON.stringify(D.seen));
  return m;
}
async function flushRemote(withSeen) {
  if (flushing) { dirty = true; return; }
  flushing = true;
  try {
    const cur = flat(withSeen), cmds = [];
    for (const [k, v] of cur) if (last.get(k) !== v) cmds.push(['SET', k, v]);
    for (const k of last.keys()) if (!cur.has(k) && !vol(k)) cmds.push(['DEL', k]);
    let batch = [], size = 0;
    for (const c of cmds) {
      const sz = c[2] ? c[2].length : 0;
      if (batch.length >= 200 || size + sz > 2e6) { await rpipe(batch); batch = []; size = 0; }
      batch.push(c); size += sz;
    }
    if (batch.length) await rpipe(batch);
    for (const [k, v] of cur) last.set(k, v);
    for (const k of [...last.keys()]) if (!cur.has(k) && !vol(k)) last.delete(k);
  } catch (e) { console.error('Ошибка сохранения в Upstash:', e.message); dirty = true; }
  finally { flushing = false; }
}
async function loadRemote() {
  const keys = (await rcmd(['KEYS', 'msgr:*'])).filter(k => !k.startsWith('msgr:u|'));
  if (!keys.length) { dirty = true; console.log('Хранилище Upstash пустое: переносим туда текущие данные'); return; }
  const nd = { docs: {}, auth: {}, phones: {}, sessions: {}, seen: {}, files: {}, reserved: {}, game: {} };
  for (let i = 0; i < keys.length; i += 20) {
    const part = keys.slice(i, i + 20), vals = await rcmd(['MGET', ...part]);
    part.forEach((k, j) => {
      const v = vals[j]; if (v == null) return;
      const [t, ...rest] = k.slice(5).split('|');
      if (t === 'd') (nd.docs[rest[0]] = nd.docs[rest[0]] || {})[rest.slice(1).join('|')] = JSON.parse(v);
      else if (t === 'a') nd.auth[rest[0]] = JSON.parse(v);
      else if (t === 'p') nd.phones[rest[0]] = v;
      else if (t === 's') nd.sessions[rest[0]] = v;
      else if (t === 'f') nd.files[rest[0]] = JSON.parse(v);
      else if (t === 'r') nd.reserved[rest[0]] = JSON.parse(v);
      else if (t === 'g') nd.game[rest[0]] = JSON.parse(v);
      else if (t === 'v') nd.seen = JSON.parse(v);
      last.set(k, v);
    });
  }
  D = nd;
  console.log('Данные загружены из Upstash: аккаунтов ' + Object.keys(D.auth).length);
}
async function ensureLocal(id) {
  const fp = path.join(UP, id);
  try { fs.statSync(fp); return true; } catch {}
  if (!REMOTE) return false;
  try { const b = await rcmd(['GET', 'msgr:u|' + id]); if (!b) return false; fs.writeFileSync(fp, Buffer.from(b, 'base64')); return true; } catch { return false; }
}
setInterval(() => { if (dirty) { dirty = false; const g = gameDirty; gameDirty = false; REMOTE ? flushRemote(g) : saveFile(); } }, REMOTE ? 3000 : 2000);
setInterval(() => { if (REMOTE) flushRemote(true); }, 300000);
async function shutdown() {
  try { while (flushing) await sleep(100); if (REMOTE) await flushRemote(true); else fs.writeFileSync(FILE, JSON.stringify(D)); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

const col = n => D.docs[n] || (D.docs[n] = {});
const rid = () => crypto.randomBytes(8).toString('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const phHash = d => crypto.createHash('sha256').update('ph:' + d).digest('hex');
const normPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); return d.length >= 10 && d.length <= 15 ? d : null; };
const isPhone = v => /^\+?[\d\s()\-]{10,}$/.test(v);
const UN = /^[a-z][a-z0-9_]{2,19}$/;
// Проверка «похож ли номер на настоящий» (формат, длина, код страны, явная подделка).
// Реальное существование номера подтверждает только Telegram-бот (см. ниже) или SMS.
function phoneProblem(d) {
  if (!d) return 'Введите номер в международном формате, например +79001234567';
  if (/^(\d)\1+$/.test(d.slice(-9))) return 'Такого номера не существует (одинаковые цифры)';
  if ('01234567890123456789'.includes(d.slice(-10)) || '98765432109876543210'.includes(d.slice(-10))) return 'Такого номера не существует (цифры идут подряд)';
  if (d[0] === '0') return 'Номер должен начинаться с кода страны без нуля, например +7…';
  if (d[0] === '7') { if (d.length !== 11) return 'Номер +7 должен содержать 11 цифр: +7 и ещё 10'; if (!'3456789'.includes(d[1])) return 'Неверный код оператора для +7'; }
  else if (d.startsWith('380') && d.length !== 12) return 'Номер Украины: +380 и ещё 9 цифр';
  else if (d.startsWith('375') && d.length !== 12) return 'Номер Беларуси: +375 и ещё 9 цифр';
  else if (d.startsWith('998') && d.length !== 12) return 'Номер Узбекистана: +998 и ещё 9 цифр';
  else if (d[0] === '1' && (d.length !== 11 || !/[2-9]/.test(d[1]) || !/[2-9]/.test(d[4]))) return 'Неверный номер США/Канады';
  return null;
}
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
    { const g = gameOf(me); g.sent++; if (sticker) g.stickers++; }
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
      un: me, nick, bio: str(data.bio, 200), created: o.created, pwh: true, ph: !!(D.auth[me] && D.auth[me].phone), phv: !!(D.auth[me] && D.auth[me].verified),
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
    if (!old) gameOf(me).reacts++;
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
    if (d.media && D.files[d.media.id]) { fs.unlink(path.join(UP, d.media.id), () => {}); if (REMOTE) rcmd(['DEL', 'msgr:u|' + d.media.id]).catch(() => {}); delete D.files[d.media.id]; }
    notify('reactions'); notify('pins');
  }
  if (c.startsWith('data/users/')) { notify('presence'); notify('statuses'); }
}

// ---------- реальное время (SSE) ----------
const clients = {}, pend = new Set();
function snapshot(me, s) {
  if (s.coll === 'trees') return Object.entries(D.game).map(([u, g]) => ({ id: u, data: { level: g.level, items: g.items, minutes: g.minutes } }));
  if (s.coll === 'game') return [{ id: 'me', data: gameView(me) }];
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
// ---------- подтверждение номера через Telegram-бота (бесплатно) ----------
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '', TG_BOT = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
const TG_ENABLED = !!(TG_TOKEN && TG_BOT);
const TG_BASE = (process.env.TELEGRAM_API || 'https://api.telegram.org') + '/bot' + TG_TOKEN;
const challenges = {};
const tg = async (method, b) => { const r = await fetch(TG_BASE + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }); return r.json(); };
function createChallenge(kind, phone, extra) {
  const token = crypto.randomBytes(12).toString('hex');
  challenges[token] = { kind, phone, exp: Date.now() + 15 * 60000, state: 'wait', ...extra };
  return { token, link: 'https://t.me/' + TG_BOT + '?start=' + token };
}
function createAccount(un, nick, salt, hash, ph, verified) {
  D.auth[un] = { salt, hash, phone: phHash(ph), raw: ph, verified: !!verified }; D.phones[phHash(ph)] = un;
  const prof = col('users')[un] = { un, nick, bio: '', created: Date.now(), pwh: true, ph: true, phv: !!verified, dmPolicy: 'all', hideSeen: false, showPhone: false };
  dirty = true; notify('users'); return prof;
}
function setPhone(me, ph, verified) {
  const h = phHash(ph);
  if (D.auth[me].phone) delete D.phones[D.auth[me].phone];
  D.auth[me].phone = h; D.auth[me].raw = ph; D.auth[me].verified = !!verified; D.phones[h] = me;
  const u = col('users')[me]; u.ph = true; u.phv = !!verified;
  if (u.showPhone) u.phone = '+' + ph; else delete u.phone;
  dirty = true; notify('users');
}
function finishChallenge(ch) {
  if (ch.kind === 'register') {
    if (D.auth[ch.un] || D.phones[phHash(ch.phone)]) { ch.state = 'error'; ch.error = 'Юзернейм или номер уже заняты'; return; }
    const prof = createAccount(ch.un, ch.nick, ch.salt, ch.hash, ch.phone, true);
    ch.result = { token: newSession(ch.un), profile: prof };
  } else if (D.phones[phHash(ch.phone)] && D.phones[phHash(ch.phone)] !== ch.me) { ch.state = 'error'; ch.error = 'Этот номер уже зарегистрирован'; return; }
  else setPhone(ch.me, ch.phone, true);
  ch.state = 'done';
}
async function tgHandle(u) {
  if (process.env.TG_DEBUG) console.log('telegram update:', JSON.stringify(u));
  const m = u.message; if (!m || !m.from) return;
  const say = (text, extra) => tg('sendMessage', { chat_id: m.chat.id, text, ...extra });
  const text = m.text || '';
  if (text.startsWith('/start')) {
    const ch = challenges[text.split(/\s+/)[1] || ''];
    if (!ch || ch.exp < Date.now() || ch.state !== 'wait') return say('Ссылка устарела. Начните регистрацию в приложении заново.');
    ch.tgUser = m.from.id;
    return say('Подтвердим номер +' + ch.phone + '. Нажмите кнопку ниже и отправьте свой контакт.', { reply_markup: { keyboard: [[{ text: '📱 Поделиться номером', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
  }
  if (m.contact) {
    const ch = Object.values(challenges).find(c => c.tgUser === m.from.id && c.state === 'wait' && c.exp > Date.now());
    if (!ch) return say('Сначала откройте ссылку из приложения.');
    if (m.contact.user_id !== m.from.id) return say('Это чужой контакт. Нажмите кнопку «Поделиться номером» и отправьте свой.');
    if (normPhone(m.contact.phone_number) !== ch.phone) { ch.state = 'error'; ch.error = 'Номер в вашем Telegram не совпадает с введённым в приложении'; return say('Номер в Telegram не совпадает с номером в приложении. Начните заново.', { reply_markup: { remove_keyboard: true } }); }
    finishChallenge(ch);
    return say(ch.state === 'done' ? '✅ Номер подтверждён. Возвращайтесь в приложение.' : '⚠️ ' + ch.error, { reply_markup: { remove_keyboard: true } });
  }
}
async function tgLoop() {
  let offset = 0;
  for (;;) {
    try {
      const d = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
      if (!d.ok) { console.error('Telegram:', d.description); await sleep(5000); continue; }
      for (const u of d.result) { offset = u.update_id + 1; await tgHandle(u).catch(e => console.error('Telegram:', e.message)); }
    } catch (e) { await sleep(5000); }
  }
}
setInterval(() => { const n = Date.now(); for (const k of Object.keys(challenges)) if (challenges[k].exp < n - 60000) delete challenges[k]; }, 60000);

// ---------- смена юзернейма ----------
function renameUser(a, b) {
  const rn = x => x === a ? b : x, now = Date.now();
  const U = col('users'); U[b] = { ...U[a], un: b }; delete U[a];
  D.auth[b] = D.auth[a]; delete D.auth[a]; D.auth[b].renamedAt = now;
  for (const h in D.phones) if (D.phones[h] === a) D.phones[h] = b;
  for (const t in D.sessions) if (D.sessions[t] === a) D.sessions[t] = b;
  if (D.seen[a] !== undefined) { D.seen[b] = D.seen[a]; delete D.seen[a]; }
  if (D.game[a]) { D.game[b] = D.game[a]; delete D.game[a]; }
  for (const f of Object.values(D.files)) if (f.un === a) f.un = b;
  for (const r of Object.values(D.reserved)) if (r.un === a) r.un = b; // прежние имена этого человека теперь числятся за новым
  D.reserved[a] = { un: b, until: now + 30 * DAY };
  const dmKey = room => room.startsWith('dm:') ? 'dm:' + room.slice(3).split(':').map(rn).sort().join(':') : room;
  for (const m of Object.values(col('chat'))) { m.un = rn(m.un); m.room = dmKey(m.room); if (m.reply) m.reply.un = rn(m.reply.un); }
  const R = col('reactions'); for (const [id, r] of Object.entries(R)) { r.room = dmKey(r.room); if (r.un === a) { r.un = b; delete R[id]; R[r.mid + '~' + b] = r; } }
  const PN = col('pins'); for (const [id, p] of Object.entries(PN)) { const nr = dmKey(id); p.room = nr; p.un = rn(p.un); p.by = rn(p.by); if (nr !== id) { delete PN[id]; PN[nr] = p; } }
  const RD = col('reads'); for (const [id, r] of Object.entries(RD)) if (r.reader === a || r.peer === a) { delete RD[id]; r.reader = rn(r.reader); r.peer = rn(r.peer); RD[r.reader + '_' + r.peer] = r; }
  const F = col('follows'); for (const [id, f] of Object.entries(F)) if (f.follower === a || f.target === a) { delete F[id]; f.follower = rn(f.follower); f.target = rn(f.target); F[f.follower + '~' + f.target] = f; }
  const M = col('members'); for (const [id, m] of Object.entries(M)) if (m.un === a) { delete M[id]; m.un = b; M[m.gid + '_' + b] = m; }
  for (const g of Object.values(col('groups'))) g.owner = rn(g.owner);
  for (const x of Object.values(col('statuses'))) x.un = rn(x.un);
  for (const x of Object.values(col('photos'))) x.un = rn(x.un);
  for (const x of Object.values(col('reports'))) { x.from = rn(x.from); x.target = rn(x.target); }
  if (D.docs['data/users/' + a]) { D.docs['data/users/' + b] = D.docs['data/users/' + a]; delete D.docs['data/users/' + a]; }
  for (const [c, docs] of Object.entries(D.docs)) if (c.startsWith('data/users/')) {
    for (const k of ['contacts', 'blocked']) if (docs[k] && Array.isArray(docs[k].list)) docs[k].list = docs[k].list.map(rn);
    if (docs.aliases && docs.aliases.map && docs.aliases.map[a] !== undefined) { docs.aliases.map[b] = docs.aliases.map[a]; delete docs.aliases.map[a]; }
  }
  dirty = true;
  ['users', 'chat', 'reactions', 'pins', 'reads', 'follows', 'members', 'groups', 'statuses', 'reports', 'presence', 'trees', 'game'].forEach(notify);
}

// ---------- Новогодняя ёлка ----------
const TICK = +process.env.GAME_TICK_MS || 60000, COINS_PER_MIN = 5, MAX_LEVEL = 6;
const ITEMS = {
  star: { name: 'Звезда', price: 60, max: 1 }, garland: { name: 'Гирлянда', price: 80, max: 1 }, lights: { name: 'Мерцающие огни', price: 120, max: 1 },
  ball: { name: 'Шар', price: 20, max: 8 }, gift: { name: 'Подарок', price: 35, max: 5 }, candy: { name: 'Леденец', price: 25, max: 4 },
  bell: { name: 'Колокольчик', price: 30, max: 3 }, snowman: { name: 'Снеговик', price: 150, max: 1 }, snow: { name: 'Снегопад над ёлкой', price: 100, max: 1 }
};
const LEVEL_COST = [0, 100, 200, 350, 550, 800]; // LEVEL_COST[i] = цена перехода с уровня i на i+1
const dayStr = () => new Date().toISOString().slice(0, 10);
const gameOf = un => D.game[un] || (D.game[un] = { minutes: 0, coins: 0, spent: 0, today: { d: '', m: 0 }, level: 1, items: {}, claimed: {}, sent: 0, reacts: 0, stickers: 0, daily: '' });
const itemCount = g => Object.values(g.items).reduce((a, b) => a + b, 0);
const TASKS = [
  { id: 'online10', title: 'Побудь в мессенджере 10 минут', goal: 10, reward: 50, cur: g => g.minutes },
  { id: 'msg5', title: 'Отправь 5 сообщений', goal: 5, reward: 40, cur: g => g.sent },
  { id: 'sticker1', title: 'Отправь стикер', goal: 1, reward: 20, cur: g => g.stickers },
  { id: 'react3', title: 'Поставь 3 реакции', goal: 3, reward: 30, cur: g => g.reacts },
  { id: 'follow2', title: 'Подпишись на 2 человек', goal: 2, reward: 30, cur: (g, un) => Object.values(col('follows')).filter(f => f.follower === un).length },
  { id: 'profile', title: 'Заполни профиль: «О себе» и фото', goal: 2, reward: 40, cur: (g, un) => { const u = col('users')[un] || {}; return (u.bio ? 1 : 0) + (u.av ? 1 : 0); } },
  { id: 'decor3', title: 'Повесь 3 украшения на ёлку', goal: 3, reward: 60, cur: g => itemCount(g) },
  { id: 'online60', title: 'Проведи в мессенджере час', goal: 60, reward: 150, cur: g => g.minutes },
  { id: 'msg50', title: 'Отправь 50 сообщений', goal: 50, reward: 200, cur: g => g.sent },
  { id: 'online300', title: 'Проведи в мессенджере 5 часов', goal: 300, reward: 500, cur: g => g.minutes }
];
function gameView(un) {
  const g = gameOf(un), t = dayStr();
  return {
    coins: g.coins, minutes: g.minutes, todayMin: g.today.d === t ? g.today.m : 0, level: g.level, items: g.items, perMin: COINS_PER_MIN,
    nextLevelCost: g.level < MAX_LEVEL ? LEVEL_COST[g.level] : 0, dailyReady: g.daily !== t,
    tasks: TASKS.map(k => { const cur = Math.min(k.cur(g, un), k.goal); return { id: k.id, title: k.title, goal: k.goal, cur, reward: k.reward, done: cur >= k.goal, claimed: !!g.claimed[k.id] }; }),
    shop: Object.entries(ITEMS).map(([id, i]) => ({ id, name: i.name, price: i.price, max: i.max, have: g.items[id] || 0 }))
  };
}
const gameChanged = () => { dirty = true; gameDirty = true; notify('game'); notify('trees'); };
let tickN = 0;
setInterval(() => {
  const on = new Set(Object.values(clients).map(c => c.me)), t = dayStr();
  on.forEach(un => { if (!D.auth[un]) return; const g = gameOf(un); g.minutes++; g.coins += COINS_PER_MIN; if (g.today.d !== t) g.today = { d: t, m: 0 }; g.today.m++; });
  if (on.size) { notify('game'); if (++tickN % 5 === 0) { notify('trees'); if (!REMOTE) dirty = true; } }
}, TICK);

const newSession = un => { const t = crypto.randomBytes(24).toString('hex'); D.sessions[t] = un; dirty = true; return t; };

async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/api/version') return send(res, 200, { v: VERSION, store: REMOTE ? 'upstash' : 'file', ephemeral: !REMOTE && !!(process.env.RENDER || process.env.RENDER_EXTERNAL_URL), tg: TG_ENABLED });
  const token = (req.headers.authorization || '').replace('Bearer ', '') || url.searchParams.get('token') || '';
  const me = D.sessions[token];
  if (p === '/api/register') {
    const b = await body(req), un = str(b.un, 20).toLowerCase(), nick = str(b.nick, 30).trim(), ph = normPhone(b.phone), pw = str(b.pw, 100);
    if (!UN.test(un)) fail(400, 'Юзернейм: 3–20 символов, английские буквы, цифры и _, первая — буква');
    if (!nick) fail(400, 'Введите никнейм');
    const prob = phoneProblem(ph); if (prob) fail(400, prob);
    if (pw.length < 6) fail(400, 'Пароль: минимум 6 символов');
    if (D.auth[un]) fail(409, 'Этот юзернейм занят');
    if (D.reserved[un] && D.reserved[un].until > Date.now()) fail(409, 'Этот юзернейм временно зарезервирован за прежним владельцем');
    if (D.phones[phHash(ph)]) fail(409, 'Этот номер уже зарегистрирован');
    const salt = crypto.randomBytes(16).toString('hex'), hash = hashPw(pw, salt);
    if (TG_ENABLED) return send(res, 200, { verify: createChallenge('register', ph, { un, nick, salt, hash }) });
    const prof = createAccount(un, nick, salt, hash, ph, false);
    return send(res, 200, { token: newSession(un), profile: prof });
  }
  if (p === '/api/verify/status') {
    const b = await body(req), ch = challenges[str(b.token, 40)];
    if (!ch || ch.exp < Date.now()) fail(404, 'Время подтверждения истекло. Начните заново');
    if (ch.state === 'wait') return send(res, 200, { state: 'wait' });
    delete challenges[b.token];
    if (ch.state === 'error') return send(res, 200, { state: 'error', error: ch.error });
    return send(res, 200, { state: 'done', ...(ch.result || {}) });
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
    const b = await body(req), ph = normPhone(b.phone), prob = phoneProblem(ph); if (prob) fail(400, prob);
    const h = phHash(ph); if (D.phones[h] && D.phones[h] !== me) fail(409, 'Этот номер уже зарегистрирован');
    if (TG_ENABLED) return send(res, 200, { verify: createChallenge('bind', ph, { me }) });
    setPhone(me, ph, false);
    return send(res, 200, {});
  }
  if (p === '/api/username') {
    const b = await body(req), nu = str(b.un, 20).toLowerCase(), a = D.auth[me], now = Date.now();
    if (me === ADMIN) fail(403, 'Юзернейм администратора менять нельзя');
    if (!UN.test(nu)) fail(400, 'Юзернейм: 3–20 символов, английские буквы, цифры и _, первая — буква');
    if (nu === me) fail(400, 'Это уже ваш юзернейм');
    if (nu === ADMIN || D.auth[nu]) fail(409, 'Этот юзернейм занят');
    const rs = D.reserved[nu]; if (rs && rs.until > now && rs.un !== me) fail(409, 'Этот юзернейм временно зарезервирован за прежним владельцем');
    renameUser(me, nu);
    return send(res, 200, { un: nu });
  }
  if (p === '/api/game/buy' || p === '/api/game/level' || p === '/api/game/claim') {
    const b = await body(req), g = gameOf(me);
    if (p === '/api/game/buy') {
      const it = ITEMS[str(b.item, 20)]; if (!it) fail(400, 'Нет такого украшения');
      const have = g.items[b.item] || 0;
      if (have >= it.max) fail(400, 'Больше нельзя: максимум ' + it.max);
      if (g.coins < it.price) fail(402, 'Не хватает монет: нужно ' + it.price);
      g.coins -= it.price; g.spent += it.price; g.items[b.item] = have + 1;
    } else if (p === '/api/game/level') {
      if (g.level >= MAX_LEVEL) fail(400, 'Ёлка уже самая большая');
      const cost = LEVEL_COST[g.level]; if (g.coins < cost) fail(402, 'Не хватает монет: нужно ' + cost);
      g.coins -= cost; g.spent += cost; g.level++;
    } else {
      const id = str(b.task, 20), t = dayStr();
      if (id === 'daily') { if (g.daily === t) fail(400, 'Подарок на сегодня уже получен'); g.daily = t; g.coins += 50; }
      else {
        const k = TASKS.find(x => x.id === id); if (!k) fail(400, 'Нет такого задания');
        if (g.claimed[id]) fail(400, 'Награда уже получена');
        if (k.cur(g, me) < k.goal) fail(400, 'Задание ещё не выполнено');
        g.claimed[id] = true; g.coins += k.reward;
      }
    }
    gameChanged();
    return send(res, 200, gameView(me));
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
    if (![...PUBLIC, 'presence', 'trees', 'game'].includes(b.coll) || b.coll === 'photos') fail(403, 'Запрещено');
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
  ws.on('finish', async () => {
    if (bad || !size) { fs.unlink(fp, () => {}); return send(res, 413, { error: 'Файл пустой или слишком большой' }); }
    D.files[id] = { id, un: me, kind, name: str(q.get('name'), 100) || 'file', type: str(q.get('type'), 100), size, dur: Math.min(+q.get('dur') || 0, 3600), ts: Date.now() };
    if (REMOTE && size <= 7e6) { try { await rcmd(['SET', 'msgr:u|' + id, fs.readFileSync(fp).toString('base64')]); } catch (e) { console.error('Не удалось сохранить файл в Upstash:', e.message); } }
    dirty = true; send(res, 200, { id });
  });
  ws.on('error', () => { if (!res.headersSent) send(res, 500, { error: 'Ошибка записи файла' }); });
}
async function serveFile(req, res, url) {
  const id = url.pathname.slice('/api/file/'.length), f = D.files[id];
  const token = url.searchParams.get('t') || (req.headers.authorization || '').replace('Bearer ', '');
  if (!D.sessions[token]) { res.writeHead(401); return res.end(); }
  if (f) await ensureLocal(id);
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
const server = http.createServer(async (req, res) => {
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
      const ka = setInterval(() => { res.write(': ping\n\n'); D.seen[me] = Date.now(); }, 25000);
      req.on('close', () => { clearInterval(ka); if (clients[cid] && clients[cid].res === res) delete clients[cid]; D.seen[me] = Date.now(); dirty = true; notify('presence'); });
      return;
    }
    if (url.pathname === '/api/upload') return await upload(req, res, url);
    if (url.pathname.startsWith('/api/file/')) return await serveFile(req, res, url);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(index()); }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (e instanceof HttpErr) return send(res, e.code, { error: e.message });
    console.error(e); send(res, 500, { error: 'Ошибка сервера' });
  }
});
async function start() {
  if (REMOTE) {
    for (let i = 1; ; i++) {
      try { await loadRemote(); break; }
      catch (e) { console.error('Не удалось загрузить данные из Upstash (' + i + '/5):', e.message); if (i >= 5) process.exit(1); await sleep(3000); }
    }
  }
  server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT + ' (хранилище: ' + (REMOTE ? 'Upstash' : 'файл') + (TG_ENABLED ? ', подтверждение номера: Telegram' : '') + ')'));
  if (TG_ENABLED) tgLoop();
}
start();

// удаляем истёкшие статусы вместе с фото
setInterval(() => {
  const now = Date.now(), st = col('statuses');
  Object.entries(st).forEach(([id, s]) => { if (s.exp < now) { if (s.photo) delete col('photos')[s.photo]; delete st[id]; dirty = true; } });
  const used = new Set(Object.values(col('chat')).filter(m => m.media).map(m => m.media.id));
  Object.values(D.files).forEach(f => { if (!used.has(f.id) && now - f.ts > 3600000) { fs.unlink(path.join(UP, f.id), () => {}); if (REMOTE) rcmd(['DEL', 'msgr:u|' + f.id]).catch(() => {}); delete D.files[f.id]; dirty = true; } });
  notify('statuses');
}, 3600000);
