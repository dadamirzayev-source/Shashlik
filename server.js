'use strict';
// Topspin — учёт заказов шашлыка. Node.js 18+, без внешних зависимостей.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const DATA = process.env.TOPSPIN_DATA || path.join(__dirname, 'data');
const FILE = path.join(DATA, 'db.json');
const PUB = path.join(__dirname, 'public');
const SESSION_DAYS = 365; // вход запоминается на год и продлевается при каждом использовании

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });

let db = { users: {}, sessions: {}, types: {}, orders: {}, v: 1, backupDay: '' };
try {
  Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8')));
} catch (e) {
  if (e.code !== 'ENOENT') { console.error('Не удалось прочитать', FILE, e.message); process.exit(1); }
}

// главный администратор (owner): только он управляет работниками
if (Object.keys(db.users).length && !Object.values(db.users).some(u => u.owner)) {
  const first = db.users.admin ? 'admin' : Object.keys(db.users).find(l => db.users[l].role === 'admin');
  if (first) db.users[first].owner = true;
}

const p2 = n => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());

function save(bump = true) {
  if (bump) db.v++;
  const today = dayKey();
  if (db.backupDay !== today && fs.existsSync(FILE)) {
    // раз в день — копия базы, храним последние 30
    try {
      fs.copyFileSync(FILE, path.join(DATA, 'backup-' + today + '.json'));
      const old = fs.readdirSync(DATA).filter(f => /^backup-.*\.json$/.test(f)).sort().slice(0, -30);
      old.forEach(f => fs.unlinkSync(path.join(DATA, f)));
    } catch (e) { console.error('Резервная копия не создана:', e.message); }
    db.backupDay = today;
  }
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

function hashPass(pass, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pass), salt, 32).toString('hex') };
}
function checkPass(user, pass) {
  const h = Buffer.from(crypto.scryptSync(String(pass), user.salt, 32).toString('hex'));
  const s = Buffer.from(user.hash);
  return h.length === s.length && crypto.timingSafeEqual(h, s);
}
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const cleanLogin = s => String(s || '').trim().toLowerCase();
const validLogin = s => /^[a-z0-9._-]{2,32}$/.test(s);

// ---- командная строка: node server.js adduser <логин> <admin|worker> [имя]  (пароль в TOPSPIN_PASS)
if (process.argv[2] === 'adduser') {
  const login = cleanLogin(process.argv[3]);
  const role = process.argv[4] === 'worker' ? 'worker' : 'admin';
  const name = process.argv.slice(5).join(' ') || login;
  const pass = process.env.TOPSPIN_PASS || '';
  if (!validLogin(login)) { console.error('Логин: 2–32 символа, латинские буквы, цифры, . _ -'); process.exit(1); }
  if (pass.length < 6) { console.error('Пароль должен быть не короче 6 символов'); process.exit(1); }
  db.users[login] = { name, role, ...hashPass(pass), ...(role === 'admin' ? { owner: true } : {}) };
  for (const [t, s] of Object.entries(db.sessions)) if (s.login === login) delete db.sessions[t];
  save();
  console.log('Пользователь «' + login + '» сохранён, роль: ' + (role === 'admin' ? 'администратор' : 'шашлычник'));
  process.exit(0);
}

// ---- HTTP
const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
};
function send(res, code, obj, extra = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...extra });
  res.end(JSON.stringify(obj));
}
function readBody(req, max = 16384) {
  return new Promise((ok, fail) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > max) { fail(new Error('big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { fail(e); } });
    req.on('error', fail);
  });
}
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(a => a[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const ipOf = req => String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
const isHttps = req => req.headers['x-forwarded-proto'] === 'https';

function authUser(req) {
  const t = cookies(req).ts;
  const s = t && db.sessions[t];
  if (!s || s.exp < Date.now()) return null;
  const u = db.users[s.login];
  return u ? { login: s.login, name: u.name, role: u.role, owner: !!u.owner } : null;
}

function state(user) {
  const d = dayKey();
  const active = [], done = [];
  for (const [id, o] of Object.entries(db.orders)) {
    if (o.status === 'cooking') active.push({ id, ...o });
    else if (o.iday === d) done.push({ id, ...o });
  }
  const types = Object.entries(db.types).map(([id, t]) => ({ id, ...t }));
  return { v: db.v, today: d, me: user, types, active, done };
}

const fails = new Map(); // защита от подбора пароля
function tooMany(ip) {
  const f = fails.get(ip);
  return f && f.n >= 8 && Date.now() - f.t < 10 * 60 * 1000;
}
function addFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t > 10 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
}

async function api(req, res, u) {
  const m = req.method, p = u.pathname;
  if (m !== 'GET') {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'Нужен JSON' });
  }
  let b = {};
  if (m === 'POST' || m === 'DELETE') {
    try { b = await readBody(req, p === '/api/types' ? 400000 : 16384); } catch (e) { return send(res, 400, { error: 'Неверный запрос' }); }
  }

  if (p === '/api/login' && m === 'POST') {
    const ip = ipOf(req);
    if (tooMany(ip)) return send(res, 429, { error: 'Слишком много попыток. Подождите 10 минут.' });
    const login = cleanLogin(b.login), user = db.users[login];
    if (!user || !checkPass(user, b.password || '')) { addFail(ip); return send(res, 401, { error: 'Неверный логин или пароль' }); }
    fails.delete(ip);
    const now = Date.now();
    for (const [t, s] of Object.entries(db.sessions)) if (s.exp < now) delete db.sessions[t];
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = { login, exp: now + SESSION_DAYS * 864e5 };
    save(false);
    const cookie = 'ts=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_DAYS * 86400 + (isHttps(req) ? '; Secure' : '');
    return send(res, 200, { state: state({ login, name: user.name, role: user.role, owner: !!user.owner }) }, { 'Set-Cookie': cookie });
  }

  const me = authUser(req);
  if (!me) return send(res, 401, { error: 'Войдите в приложение' });
  // продлеваем вход, пока приложением пользуются (не чаще раза в сутки)
  const tok = cookies(req).ts, ses = db.sessions[tok];
  if (ses && ses.exp - Date.now() < (SESSION_DAYS - 1) * 864e5 && !(p === '/api/logout')) {
    ses.exp = Date.now() + SESSION_DAYS * 864e5; save(false);
    res.setHeader('Set-Cookie', 'ts=' + tok + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_DAYS * 86400 + (isHttps(req) ? '; Secure' : ''));
  }
  const admin = me.role === 'admin';
  const owner = !!me.owner;
  const ok = () => send(res, 200, { state: state(me) });

  if (p === '/api/logout' && m === 'POST') {
    delete db.sessions[cookies(req).ts]; save(false);
    return send(res, 200, {}, { 'Set-Cookie': 'ts=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
  }
  if (p === '/api/state' && m === 'GET') {
    if (+u.searchParams.get('v') === db.v && u.searchParams.get('day') === dayKey()) return send(res, 200, { same: true });
    return ok();
  }
  if (p === '/api/report' && m === 'GET') {
    const d = String(u.searchParams.get('day') || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return send(res, 400, { error: 'Неверная дата' });
    const list = Object.entries(db.orders).filter(([, o]) => o.status === 'done' && o.iday === d).map(([id, o]) => ({ id, ...o }));
    return send(res, 200, { day: d, orders: list });
  }

  // заказы
  if (p === '/api/orders' && m === 'POST') {
    const t = db.types[b.typeId];
    const qty = Math.floor(+b.qty);
    if (!t) return send(res, 400, { error: 'Такого вида шашлыка нет' });
    if (!(qty >= 1 && qty <= 999)) return send(res, 400, { error: 'Неверное количество' });
    const id = uid();
    db.orders[id] = { typeId: b.typeId, name: t.name, price: t.price, qty, comment: String(b.comment || '').slice(0, 200), status: 'cooking', created: Date.now(), day: dayKey(), iday: null, by: me.login };
    save();
    return send(res, 200, { id, state: state(me) });
  }
  let mm = p.match(/^\/api\/orders\/([\w-]+)(?:\/(give|back))?$/);
  if (mm) {
    const o = db.orders[mm[1]];
    if (!o) return send(res, 404, { error: 'Заказ не найден' });
    if (m === 'POST' && mm[2] === 'give') { o.status = 'done'; o.issued = Date.now(); o.iday = dayKey(); o.issuedBy = me.login; save(); return ok(); }
    if (m === 'POST' && mm[2] === 'back') { o.status = 'cooking'; o.issued = null; o.iday = null; save(); return ok(); }
    if (m === 'DELETE' && !mm[2]) { delete db.orders[mm[1]]; save(); return ok(); }
  }

  // виды шашлыка (только администратор)
  if (p === '/api/types' && m === 'POST') {
    if (!admin) return send(res, 403, { error: 'Только для администратора' });
    const name = String(b.name || '').trim().slice(0, 60), price = Math.round(+b.price);
    if (!name || !(price > 0 && price < 1e9)) return send(res, 400, { error: 'Укажите название и цену' });
    const desc = String(b.desc || '').trim().slice(0, 40);
    const icon = ['fire', 'leaf', 'sweet', 'chicken'].includes(b.icon) ? b.icon : '';
    let photo = String(b.photo || '');
    if (!(photo === '' || photo === 'kebab' || photo === 'wings' || (photo.length < 300000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(photo)))) photo = '';
    const id = b.id && db.types[b.id] ? b.id : uid();
    db.types[id] = { name, price, desc, icon, photo, created: db.types[id] ? db.types[id].created : Date.now() };
    save(); return ok();
  }
  mm = p.match(/^\/api\/types\/([\w-]+)$/);
  if (mm && m === 'DELETE') {
    if (!admin) return send(res, 403, { error: 'Только для администратора' });
    delete db.types[mm[1]]; save(); return ok();
  }

  // работники (только администратор)
  if (p === '/api/users' && m === 'GET') {
    if (!owner) return send(res, 403, { error: 'Только для администратора' });
    return send(res, 200, { users: Object.entries(db.users).map(([login, x]) => ({ login, name: x.name, role: x.role, owner: !!x.owner })) });
  }
  if (p === '/api/users' && m === 'POST') {
    if (!owner) return send(res, 403, { error: 'Только для администратора' });
    const login = cleanLogin(b.login), pass = String(b.password || ''), role = b.role === 'admin' ? 'admin' : 'worker';
    const name = String(b.name || '').trim().slice(0, 60) || login;
    if (!validLogin(login)) return send(res, 400, { error: 'Логин: 2–32 символа, латинские буквы, цифры, . _ -' });
    const ex = db.users[login];
    if (ex && ex.owner && login !== me.login) return send(res, 400, { error: 'Главного администратора изменить нельзя' });
    const keepOwner = ex && ex.owner;
    if (!ex && pass.length < 6) return send(res, 400, { error: 'Пароль — минимум 6 символов' });
    if (pass && pass.length < 6) return send(res, 400, { error: 'Пароль — минимум 6 символов' });
    if (ex && ex.role === 'admin' && role !== 'admin' && Object.values(db.users).filter(x => x.role === 'admin').length < 2)
      return send(res, 400, { error: 'Должен остаться хотя бы один администратор' });
    db.users[login] = { name, role: keepOwner ? 'admin' : role, ...(pass ? hashPass(pass) : { salt: ex.salt, hash: ex.hash }), ...(keepOwner ? { owner: true } : {}) };
    if (pass || (ex && ex.role !== role)) for (const [t, s] of Object.entries(db.sessions)) if (s.login === login && login !== me.login) delete db.sessions[t];
    save(false);
    return send(res, 200, { ok: true });
  }
  mm = p.match(/^\/api\/users\/([a-z0-9._-]+)$/);
  if (mm && m === 'DELETE') {
    if (!owner) return send(res, 403, { error: 'Только главный администратор управляет работниками' });
    if (db.users[mm[1]] && db.users[mm[1]].owner) return send(res, 400, { error: 'Главного администратора удалить нельзя' });
    if (mm[1] === me.login) return send(res, 400, { error: 'Нельзя удалить самого себя' });
    delete db.users[mm[1]];
    for (const [t, s] of Object.entries(db.sessions)) if (s.login === mm[1]) delete db.sessions[t];
    save(false);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Не найдено' });
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-180.png': ['icon-180.png', 'image/png'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/apple-touch-icon.png': ['icon-180.png', 'image/png'],
  '/favicon.ico': ['icon-192.png', 'image/png'],
  '/img/head.jpg': ['img/head.jpg', 'image/jpeg'],
  '/img/kebab.jpg': ['img/kebab.jpg', 'image/jpeg'],
  '/img/wings.jpg': ['img/wings.jpg', 'image/jpeg']
};
function serveStatic(req, res, p) {
  const f = STATIC[p];
  if (!f || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, SEC); return res.end('Not found'); }
  fs.readFile(path.join(PUB, f[0]), (err, buf) => {
    if (err) { res.writeHead(404, SEC); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': f[1].startsWith('text/html') ? 'no-cache' : 'max-age=86400', ...SEC });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://local');
    if (u.pathname.startsWith('/api/')) return await api(req, res, u);
    serveStatic(req, res, u.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Ошибка сервера' });
  }
}).listen(PORT, HOST, () => {
  console.log('Topspin работает: http://' + HOST + ':' + PORT);
  if (!Object.keys(db.users).length) console.log('Пользователей нет. Создайте администратора: TOPSPIN_PASS=пароль node server.js adduser admin admin');
});
