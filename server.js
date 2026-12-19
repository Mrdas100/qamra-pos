// Qamra POS backend: static site + sync API + table orders/calls on PostgreSQL.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.TOKEN_SECRET || crypto.createHash('sha256').update('qp:' + ADMIN_PASSWORD).digest('hex');
const ALLOWED_ORIGINS = ['https://mrdas100.github.io', 'capacitor://localhost', 'http://localhost'];
const MAX_BODY = 25 * 1024 * 1024;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: /sslmode=require/.test(process.env.DATABASE_URL || '') ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

async function migrate() {
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS doc_seq;
    CREATE TABLE IF NOT EXISTS docs(
      coll text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
      u bigint NOT NULL DEFAULT 0, del boolean NOT NULL DEFAULT false,
      seq bigint NOT NULL DEFAULT nextval('doc_seq'),
      PRIMARY KEY (coll, id));
    CREATE INDEX IF NOT EXISTS docs_seq ON docs(seq);
    CREATE INDEX IF NOT EXISTS docs_live ON docs(coll) WHERE coll IN ('orders','calls');
    CREATE TABLE IF NOT EXISTS backups(day date PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), n int NOT NULL, data jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS kv(k text PRIMARY KEY, v jsonb NOT NULL);`);
}

// ---------- daily snapshots (kept 30 days) ----------
async function snapshot() {
  const day = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10); // Riyadh date
  const r = await pool.query(`SELECT coll,id,data FROM docs WHERE coll NOT IN ('orders','calls') AND NOT del`);
  const data = {}; for (const x of r.rows) (data[x.coll] = data[x.coll] || []).push(x.data);
  await pool.query(`INSERT INTO backups(day,n,data) VALUES($1,$2,$3) ON CONFLICT(day) DO UPDATE SET at=now(),n=EXCLUDED.n,data=EXCLUDED.data`, [day, r.rows.length, data]);
  await pool.query(`DELETE FROM backups WHERE day < (now() AT TIME ZONE 'Asia/Riyadh')::date - 30`);
  console.log('snapshot', day, r.rows.length);
}
function scheduleSnapshots() {
  const run = () => snapshot().then(() => { health.lastBackup = Date.now(); }).catch(e => { console.error('snapshot', e); logErr('server', 'النسخ الاحتياطي: ' + e.message); });
  run(); setInterval(run, 6 * 3600e3).unref();
}

// ---------- health monitor + daily Telegram report ----------
const STARTED = Date.now();
const health = { lastBackup: 0, errors: [] };           // errors: {at, src, msg}
function logErr(src, msg) { health.errors.push({ at: Date.now(), src, msg: String(msg).slice(0, 200) }); if (health.errors.length > 300) health.errors.splice(0, 100); }
async function kvGet(k, def) { const r = await pool.query('SELECT v FROM kv WHERE k=$1', [k]); return r.rows.length ? r.rows[0].v : def; }
async function kvSet(k, v) { await pool.query('INSERT INTO kv(k,v) VALUES($1,$2) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v', [k, JSON.stringify(v)]); }
const riyadh = (t = Date.now()) => new Date(t + 3 * 3600e3);
const rDay = (t) => riyadh(t).toISOString().slice(0, 10);
const hhmm = (t) => riyadh(t).toISOString().slice(11, 16);
const money = (n) => (Math.round((+n || 0) * 100) / 100).toFixed(2);
const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
async function tg(cfg, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${cfg.token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({})); if (!j.ok) throw new Error(j.description || ('Telegram HTTP ' + r.status)); return j.result;
}
async function buildReport() {
  const now = Date.now(), warn = [], lines = [];
  // database
  let dbOk = true, nDocs = 0;
  try { nDocs = Number((await pool.query(`SELECT count(*) FROM docs WHERE NOT del`)).rows[0].count); } catch (e) { dbOk = false; warn.push('قاعدة البيانات لا تستجيب'); }
  lines.push(`${dbOk ? '✅' : '❌'} الخادم وقاعدة البيانات${dbOk ? ` — تعمل (${nDocs} سجل)` : ''}`);
  // backup
  let lastB = health.lastBackup;
  try { const r = await pool.query(`SELECT extract(epoch from max(at))*1000 AS t, count(*) AS n FROM backups`); lastB = Math.max(lastB, Number(r.rows[0].t) || 0); var nB = Number(r.rows[0].n); } catch (e) {}
  const bAge = lastB ? (now - lastB) / 3600e3 : 999;
  if (bAge > 7) warn.push('آخر نسخة احتياطية قديمة');
  lines.push(`${bAge <= 7 ? '✅' : '⚠️'} النسخ الاحتياطي — آخر نسخة ${lastB ? rDay(lastB) + ' ' + hhmm(lastB) : 'لا يوجد'}${nB ? ` (${nB} نسخة محفوظة)` : ''}`);
  // devices
  const devs = await kvGet('devices', {});
  const dl = Object.entries(devs).filter(([, d]) => now - d.seen < 7 * 864e5).sort((a, b) => b[1].seen - a[1].seen);
  if (!dl.length) lines.push('ℹ️ الأجهزة — لم يتصل أي جهاز خلال الأسبوع');
  else {
    lines.push('📱 الأجهزة:');
    for (const [id, d] of dl) {
      const off = (now - d.seen) / 3600e3, ob = d.outbox || 0; let st = '✅';
      if (ob > 0 && off > 1) { st = '⚠️'; warn.push(`جهاز ${d.prefix || id} فيه ${ob} عملية لم ترفع`); }
      lines.push(`   ${st} ${esc(d.prefix || id)}${d.name ? ' · ' + esc(d.name) : ''} — آخر اتصال ${off < 1 ? 'قبل دقائق' : rDay(d.seen) + ' ' + hhmm(d.seen)}${ob ? ` · بانتظار الرفع: ${ob}` : ''}${d.printer ? ' · طابعة: ' + esc(d.printer) : ''}`);
    }
  }
  // errors last 24h
  const errs = health.errors.filter(e => now - e.at < 864e5);
  const devErr = await kvGet('deverrors', []); const derr = devErr.filter(e => now - e.at < 864e5);
  const all = errs.concat(derr);
  if (all.length) warn.push(`${all.length} خطأ خلال 24 ساعة`);
  lines.push(`${all.length ? '⚠️' : '✅'} الأخطاء خلال 24 ساعة — ${all.length ? all.length : 'لا يوجد'}`);
  const uniq = {}; for (const e of all) { const k = e.src + ': ' + e.msg; uniq[k] = (uniq[k] || 0) + 1; }
  Object.entries(uniq).sort((a, b) => b[1] - a[1]).slice(0, 5).forEach(([k, n]) => lines.push(`   • ${esc(k)}${n > 1 ? ' ×' + n : ''}`));
  // sales yesterday
  const y = rDay(now - 864e5);
  try {
    const r = await pool.query(`SELECT data FROM docs WHERE coll='sales' AND NOT del AND data->>'date'=$1`, [y]);
    let n = 0, tot = 0, cash = 0, card = 0, ret = 0;
    for (const { data: s } of r.rows) { if (s.type === 'return') ret++; else n++; tot += +s.total || 0; cash += +(s.pay && s.pay.cash) || 0; card += +(s.pay && s.pay.card) || 0; }
    lines.push(`💰 مبيعات أمس (${y}): ${n} فاتورة — ${money(tot)} ر.س (نقدي ${money(cash)} · شبكة ${money(card)})${ret ? ` · مرتجعات ${ret}` : ''}`);
  } catch (e) {}
  // shifts
  try {
    const r = await pool.query(`SELECT data FROM docs WHERE coll='shifts' AND NOT del AND (data->>'closedAt') IS NULL`);
    for (const { data: sh } of r.rows) { const h = (now - Date.parse(sh.openedAt)) / 3600e3; if (h > 20) warn.push(`وردية مفتوحة منذ ${Math.round(h)} ساعة`); }
    lines.push(`🕒 الورديات المفتوحة: ${r.rows.length}`);
  } catch (e) {}
  // stuck table orders
  try {
    const r = await pool.query(`SELECT count(*) FROM docs WHERE coll='orders' AND data->>'status'='new' AND u < $1`, [now - 3600e3]);
    const k = Number(r.rows[0].count); if (k) { warn.push(`${k} طلب طاولة معلّق أكثر من ساعة`); lines.push(`⚠️ طلبات طاولات معلّقة: ${k}`); }
  } catch (e) {}
  const head = warn.length ? `⚠️ <b>كاشير شاهي قمرا — يوجد ${warn.length} تنبيه</b>` : '✅ <b>كاشير شاهي قمرا — كل شيء تمام</b>';
  return `${head}\n${rDay(now)} · ${hhmm(now)}\n\n${lines.join('\n')}${warn.length ? '\n\n<b>التنبيهات:</b>\n' + warn.map(w => '• ' + esc(w)).join('\n') : ''}\n\nيعمل الخادم منذ ${Math.round((now - STARTED) / 3600e3)} ساعة`;
}
async function sendReport(force) {
  const cfg = await kvGet('notify', {});
  if (!cfg.token || !cfg.chat) throw new Error('لم يتم ربط تيليجرام');
  if (!force && !cfg.on) return false;
  await tg(cfg, 'sendMessage', { chat_id: cfg.chat, text: await buildReport(), parse_mode: 'HTML', disable_web_page_preview: true });
  return true;
}
function scheduleReports() {
  setInterval(async () => {
    try {
      const cfg = await kvGet('notify', {}); if (!cfg.on || !cfg.token || !cfg.chat) return;
      const r = riyadh(), today = rDay();
      if (r.getUTCHours() === (cfg.hour ?? 9) && cfg.lastSent !== today) { cfg.lastSent = today; await kvSet('notify', cfg); await sendReport(); }
    } catch (e) { console.error('report', e); logErr('server', 'التقرير اليومي: ' + e.message); }
  }, 60e3).unref();
}

// ---------- helpers ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8' };
const PUBLIC_FILES = /^\/(index\.html|table\.html|sw\.js|manifest\.json|logo\.png|icon-192\.png|icon-512\.png|apple-touch-icon\.png|favicon\.ico)$/;

function cors(req, res) {
  const o = req.headers.origin;
  if (o && ALLOWED_ORIGINS.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
}
function send(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(b);
}
function body(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function ip(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); const a = (buckets.get(key) || []).filter(t => now - t < windowMs);
  a.push(now); buckets.set(key, a); return a.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of buckets) if (!a.some(t => now - t < 3600e3)) buckets.delete(k); }, 600e3).unref();

// ---------- auth ----------
function sign(email, exp) { return crypto.createHmac('sha256', SECRET).update(email + '|' + exp).digest('base64url'); }
function makeToken(email) { const exp = Date.now() + 365 * 864e5; return Buffer.from(email + '|' + exp).toString('base64url') + '.' + sign(email, exp); }
function checkToken(t) {
  if (!t) return null; const [p, s] = String(t).split('.'); if (!p || !s) return null;
  const [email, exp] = Buffer.from(p, 'base64url').toString().split('|');
  if (!email || +exp < Date.now()) return null;
  const good = sign(email, exp);
  if (good.length !== s.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(s))) return null;
  return email === ADMIN_EMAIL ? email : null;
}
function authOf(req, url) {
  const h = req.headers.authorization || '';
  return checkToken(h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token'));
}

// ---------- live stream ----------
const streams = new Set();
function notify() { for (const r of streams) r.write('data: ' + Date.now() + '\n\n'); }
setInterval(() => { for (const r of streams) r.write(': ping\n\n'); }, 25e3).unref();

async function upsert(client, coll, d) {
  const u = Number(d._u) || Date.now();
  await client.query(
    `INSERT INTO docs(coll,id,data,u,del) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (coll,id) DO UPDATE SET data=EXCLUDED.data,u=EXCLUDED.u,del=EXCLUDED.del,seq=nextval('doc_seq')
     WHERE docs.u <= EXCLUDED.u`,
    [coll, String(d.id), d, u, !!d._del]);
}

let menuCache = null;
async function menu() {
  if (menuCache && Date.now() - menuCache.at < 60e3) return menuCache.v;
  const r = await pool.query(`SELECT coll,data FROM docs WHERE coll IN ('cats','products') AND NOT del OR (coll='meta' AND id='settings')`);
  const cats = [], products = []; let pub = {};
  for (const x of r.rows) {
    if (x.coll === 'cats') cats.push(x.data);
    else if (x.coll === 'products') { const p = x.data; if (p.active !== false) products.push({ id: p.id, name: p.name, cat: p.cat, price: p.price, sizes: p.sizes, img: p.img, active: p.active }); }
    else pub = { loyaltyUrl: x.data.loyaltyUrl || '', loyaltyText: x.data.loyaltyText || '' };
  }
  menuCache = { at: Date.now(), v: { cats, products, pub } };
  return menuCache.v;
}
const isInt = (v, a, b) => Number.isInteger(v) && v >= a && v <= b;
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

// ---------- routes ----------
async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/api/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && req.method === 'POST') {
    if (limited('login:' + ip(req), 10, 15 * 60e3)) return send(res, 429, { error: 'محاولات كثيرة، حاول بعد قليل' });
    const b = await body(req);
    const e = str(b.email, 200).trim().toLowerCase(), pw = str(b.password, 200);
    const okE = ADMIN_EMAIL && e === ADMIN_EMAIL;
    const okP = ADMIN_PASSWORD && pw.length === ADMIN_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
    if (!okE || !okP) return send(res, 401, { error: 'البريد أو كلمة المرور غير صحيحة' });
    return send(res, 200, { token: makeToken(e), email: e });
  }

  // ---- public (table menu) ----
  if (p === '/api/menu' && req.method === 'GET') return send(res, 200, await menu());
  if (p === '/api/orders' && req.method === 'POST') {
    if (limited('ord:' + ip(req), 6, 10 * 60e3)) return send(res, 429, { error: 'طلبات كثيرة' });
    const b = await body(req);
    const table = Number(b.table);
    if (!isInt(table, 1, 200) || !Array.isArray(b.items) || !b.items.length || b.items.length > 40) return send(res, 400, { error: 'bad order' });
    const items = b.items.map(i => ({ pid: str(i.pid, 60), name: str(i.name, 120), size: str(i.size, 40), qty: Math.max(1, Math.min(99, parseInt(i.qty, 10) || 1)), note: str(i.note, 120) }));
    const now = Date.now();
    const d = { id: crypto.randomBytes(10).toString('hex'), table, items, total: Math.round((Number(b.total) || 0) * 100) / 100, note: str(b.note, 200), name: str(b.name, 40), status: 'new', ts: now, _u: now };
    await upsert(pool, 'orders', d); notify();
    return send(res, 200, { id: d.id });
  }
  let m;
  if ((m = p.match(/^\/api\/orders\/([a-f0-9]{20})$/)) && req.method === 'GET') {
    const r = await pool.query(`SELECT data FROM docs WHERE coll='orders' AND id=$1`, [m[1]]);
    if (!r.rows.length) return send(res, 404, { error: 'not found' });
    const o = r.rows[0].data;
    return send(res, 200, { status: o.status, table: o.table, count: (o.items || []).reduce((a, x) => a + x.qty, 0), total: o.total });
  }
  if (p === '/api/calls' && req.method === 'POST') {
    const b = await body(req); const table = Number(b.table);
    if (!isInt(table, 1, 200)) return send(res, 400, { error: 'bad table' });
    if (limited('call:' + ip(req), 3, 5 * 60e3)) return send(res, 429, { error: 'تم إرسال النداء' });
    const now = Date.now();
    await upsert(pool, 'calls', { id: crypto.randomBytes(10).toString('hex'), table, status: 'new', ts: now, _u: now }); notify();
    return send(res, 200, { ok: true });
  }

  // ---- authenticated ----
  const who = authOf(req, url);
  if (!who) return send(res, 401, { error: 'unauthorized' });

  if (p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\ndata: hello\n\n');
    streams.add(res); req.on('close', () => streams.delete(res));
    return;
  }
  if (p === '/api/pull' && req.method === 'GET') {
    const since = Math.max(0, parseInt(url.searchParams.get('since'), 10) || 0);
    const r = await pool.query(`SELECT coll,data,seq FROM docs WHERE seq>$1 AND coll NOT IN ('orders','calls') ORDER BY seq LIMIT 300`, [since]);
    const last = r.rows.length ? Number(r.rows[r.rows.length - 1].seq) : since;
    return send(res, 200, { docs: r.rows.map(x => ({ c: x.coll, d: x.data })), last, more: r.rows.length === 300 });
  }
  if (p === '/api/live' && req.method === 'GET') {
    const r = await pool.query(`SELECT coll,data FROM docs WHERE coll IN ('orders','calls') AND data->>'status'='new' ORDER BY u`);
    return send(res, 200, { orders: r.rows.filter(x => x.coll === 'orders').map(x => x.data), calls: r.rows.filter(x => x.coll === 'calls').map(x => x.data) });
  }
  if (p === '/api/backups' && req.method === 'GET') {
    const r = await pool.query(`SELECT day::text AS day,at,n FROM backups ORDER BY day DESC`);
    return send(res, 200, { backups: r.rows });
  }
  if ((m = p.match(/^\/api\/backups\/(\d{4}-\d{2}-\d{2}|now)$/)) && req.method === 'GET') {
    if (m[1] === 'now') await snapshot();
    const day = m[1] === 'now' ? new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10) : m[1];
    const r = await pool.query(`SELECT data FROM backups WHERE day=$1`, [day]);
    if (!r.rows.length) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'content-disposition': `attachment; filename="qamra-backup-${day}.json"` });
    return res.end(JSON.stringify({ app: 'qamra-pos', day, data: r.rows[0].data }));
  }
  if (p === '/api/report' && req.method === 'POST') {          // device heartbeat + client errors
    const b = await body(req); const dev = str(b.dev, 40); if (!dev) return send(res, 400, { error: 'dev' });
    const devs = await kvGet('devices', {});
    devs[dev] = { seen: Date.now(), prefix: str(b.prefix, 10), name: str(b.name, 40), outbox: Math.max(0, parseInt(b.outbox, 10) || 0), printer: str(b.printer, 20), ver: str(b.ver, 20) };
    await kvSet('devices', devs);
    if (Array.isArray(b.errors) && b.errors.length) {
      const list = await kvGet('deverrors', []); const now = Date.now();
      for (const e of b.errors.slice(0, 20)) list.push({ at: Number(e.at) || now, src: 'جهاز ' + (str(b.prefix, 10) || dev), msg: str(e.msg, 200) });
      await kvSet('deverrors', list.filter(e => now - e.at < 3 * 864e5).slice(-300));
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/notify' && req.method === 'GET') {
    const c = await kvGet('notify', {});
    return send(res, 200, { on: !!c.on, hour: c.hour ?? 9, chat: c.chat || '', hasToken: !!c.token, lastSent: c.lastSent || '' });
  }
  if (p === '/api/notify' && req.method === 'POST') {
    const b = await body(req); const c = await kvGet('notify', {});
    if (typeof b.token === 'string' && b.token.trim()) c.token = str(b.token, 100).trim();
    if (b.chat != null) c.chat = str(String(b.chat), 40).trim();
    if (b.on != null) c.on = !!b.on;
    if (b.hour != null && isInt(Number(b.hour), 0, 23)) c.hour = Number(b.hour);
    await kvSet('notify', c); return send(res, 200, { ok: true });
  }
  if (p === '/api/notify/detect' && req.method === 'POST') {
    const c = await kvGet('notify', {}); if (!c.token) return send(res, 400, { error: 'أدخل رمز البوت أولاً' });
    try {
      const ups = await tg(c, 'getUpdates', { limit: 50 });
      const m = ups.reverse().map(u => u.message || u.channel_post || u.my_chat_member).find(x => x && x.chat);
      if (!m) return send(res, 404, { error: 'أرسل /start للبوت من تيليجرام ثم أعد المحاولة' });
      c.chat = String(m.chat.id); await kvSet('notify', c);
      return send(res, 200, { chat: c.chat, name: m.chat.title || [m.chat.first_name, m.chat.last_name].filter(Boolean).join(' ') || m.chat.username || '' });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (p === '/api/notify/preview' && req.method === 'GET') return send(res, 200, { text: await buildReport() });
  if (p === '/api/notify/test' && req.method === 'POST') {
    try { await sendReport(true); return send(res, 200, { ok: true }); } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (p === '/api/push' && req.method === 'POST') {
    const b = await body(req);
    if (!Array.isArray(b.docs)) return send(res, 400, { error: 'docs required' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const x of b.docs) { if (!x || !x.c || !x.d || x.d.id == null || !/^[a-z]{2,20}$/.test(x.c)) continue; await upsert(client, x.c, x.d); }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    if (b.docs.some(x => x && /^(cats|products|meta)$/.test(x.c))) menuCache = null;
    notify();
    return send(res, 200, { ok: true, n: b.docs.length });
  }
  return send(res, 404, { error: 'not found' });
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  if (!PUBLIC_FILES.test(p)) { res.writeHead(404); return res.end('Not found'); }
  const f = path.join(ROOT, p);
  fs.readFile(f, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(f);
    const noCache = ext === '.html' || p === '/sw.js' || p === '/manifest.json';
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': noCache ? 'no-cache' : 'public, max-age=86400',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      cors(req, res);
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      return await api(req, res, url);
    }
    return serveStatic(req, res, url);
  } catch (e) {
    console.error(e); logErr('server', (url.pathname || '') + ' ' + e.message);
    if (!res.headersSent) send(res, e.message === 'too large' ? 413 : 500, { error: 'server error' });
  }
});
server.keepAliveTimeout = 65e3;

process.on('uncaughtException', e => { console.error(e); logErr('server', e.message); });
process.on('unhandledRejection', e => { console.error(e); logErr('server', (e && e.message) || String(e)); });
migrate().then(() => { server.listen(PORT, () => console.log('qamra-pos on ' + PORT)); scheduleSnapshots(); scheduleReports(); })
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
