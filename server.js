// Qamra POS backend: static site + sync API + table orders/calls on PostgreSQL.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const zlib = require('zlib');
const DLV = require('./delivery');
const webpush = require('web-push');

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
const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const dLabel = (t) => { const d = riyadh(t); return `${DAYS[d.getUTCDay()]} ${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`; };
const num = (n) => (+n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ago = (t) => { const m = Math.round((Date.now() - t) / 60e3); if (m < 2) return 'الآن'; if (m < 60) return `قبل ${m} د`; const h = Math.round(m / 60); if (h < 24) return `قبل ${h} س`; return `قبل ${Math.round(h / 24)} يوم`; };
const PRN = { usb: 'USB', browser: 'المتصفح', rawbt: 'RawBT', net: 'شبكة' };
async function buildReport() {
  const now = Date.now(), warn = [], L = [];
  const SEP = '━━━━━━━━━━━━━━';
  // ---- system
  let dbOk = true, nDocs = 0, nB = 0, lastB = health.lastBackup;
  try { nDocs = Number((await pool.query(`SELECT count(*) FROM docs WHERE NOT del`)).rows[0].count); } catch (e) { dbOk = false; warn.push('قاعدة البيانات لا تستجيب'); }
  try { const r = await pool.query(`SELECT extract(epoch from max(at))*1000 AS t, count(*) AS n FROM backups`); lastB = Math.max(lastB, Number(r.rows[0].t) || 0); nB = Number(r.rows[0].n); } catch (e) {}
  const bOk = lastB && (now - lastB) < 7 * 3600e3; if (!bOk) warn.push('النسخة الاحتياطية متأخرة');
  const upH = Math.round((now - STARTED) / 3600e3);
  L.push('🖥 <b>النظام</b>');
  L.push(`• الخادم: يعمل ✅ ${upH ? `(منذ ${upH} ساعة)` : '(أُعيد تشغيله مؤخراً)'}`);
  L.push(`• قاعدة البيانات: ${dbOk ? `سليمة ✅ (${nDocs.toLocaleString('en-US')} سجل)` : 'لا تستجيب ❌'}`);
  L.push(`• النسخ الاحتياطي: ${bOk ? '✅' : '⚠️'} آخر نسخة ${lastB ? hhmm(lastB) + ' (' + ago(lastB) + ')' : '—'} · محفوظ ${nB} نسخة`);
  // ---- devices
  const devs = await kvGet('devices', {});
  const dl = Object.entries(devs).filter(([, d]) => now - d.seen < 7 * 864e5).sort((a, b) => (a[1].prefix || '').localeCompare(b[1].prefix || ''));
  L.push('', `📱 <b>الأجهزة</b> (${dl.length})`);
  if (!dl.length) L.push('• لم يتصل أي جهاز خلال الأسبوع');
  for (const [id, d] of dl) {
    const off = now - d.seen > 3600e3, ob = d.outbox || 0; let st = '✅';
    if (ob && off) { st = '⚠️'; warn.push(`جهاز ${d.prefix || id}: ${ob} عملية لم ترتفع للسحابة`); }
    L.push(`• ${st} جهاز <b>${esc(d.prefix || id)}</b>${d.name ? ' · ' + esc(d.name) : ''}\n   آخر اتصال ${ago(d.seen)}${d.printer ? ' · طابعة ' + esc(PRN[d.printer] || d.printer) : ''}${ob ? ` · ⏳ ${ob} بانتظار الرفع` : ''}`);
  }
  // ---- errors
  const devErr = (await kvGet('deverrors', [])).filter(e => now - e.at < 864e5);
  const all = health.errors.filter(e => now - e.at < 864e5).concat(devErr);
  L.push('', `🧯 <b>الأخطاء</b> (آخر 24 ساعة)`);
  if (!all.length) L.push('• لا يوجد أخطاء ✅');
  else {
    warn.push(`${all.length} خطأ خلال 24 ساعة`);
    const u = {}; for (const e of all) { const k = e.src + ' — ' + e.msg; u[k] = (u[k] || 0) + 1; }
    Object.entries(u).sort((a, b) => b[1] - a[1]).slice(0, 5).forEach(([k, n]) => L.push(`• ${esc(k)}${n > 1 ? ` (×${n})` : ''}`));
  }
  // ---- sales yesterday
  const yT = now - 864e5, y = rDay(yT);
  try {
    const r = await pool.query(`SELECT data FROM docs WHERE coll='sales' AND NOT del AND data->>'date'=$1`, [y]);
    let n = 0, tot = 0, cash = 0, card = 0, ret = 0, retAmt = 0;
    for (const { data: s } of r.rows) { if (s.type === 'return') { ret++; retAmt += Math.abs(+s.total || 0); } else n++; tot += +s.total || 0; cash += +(s.pay && s.pay.cash) || 0; card += +(s.pay && s.pay.card) || 0; }
    L.push('', `💰 <b>مبيعات أمس</b> — ${dLabel(yT)}`);
    L.push(`• عدد الفواتير: <b>${n}</b>`, `• الإجمالي: <b>${num(tot)} ر.س</b>`, `• نقدي: ${num(cash)}  |  شبكة: ${num(card)}`);
    if (ret) L.push(`• المرتجعات: ${ret} (${num(retAmt)} ر.س)`);
    if (n) L.push(`• متوسط الفاتورة: ${num(tot / n)} ر.س`);
  } catch (e) {}
  // ---- shifts & orders
  try {
    const r = await pool.query(`SELECT data FROM docs WHERE coll='shifts' AND NOT del AND (data->>'closedAt') IS NULL`);
    L.push('', '🕒 <b>الورديات</b>');
    if (!r.rows.length) L.push('• لا توجد وردية مفتوحة');
    for (const { data: sh } of r.rows) { const h = Math.round((now - Date.parse(sh.openedAt)) / 3600e3); if (h > 20) warn.push(`وردية مفتوحة منذ ${h} ساعة`); L.push(`• مفتوحة منذ ${h} ساعة${sh.openedBy ? ' · ' + esc(sh.openedBy) : ''}${h > 20 ? ' ⚠️' : ''}`); }
    const o = Number((await pool.query(`SELECT count(*) FROM docs WHERE coll='orders' AND data->>'status'='new' AND u < $1`, [now - 3600e3])).rows[0].count);
    if (o) { warn.push(`${o} طلب طاولة معلّق أكثر من ساعة`); L.push(`• ⚠️ طلبات طاولات معلّقة: ${o}`); }
  } catch (e) {}
  const head = [`${warn.length ? '⚠️' : '✅'} <b>تقرير كاشير شاهي قمرا</b>`, `📅 ${dLabel(now)} · ${hhmm(now)}`, '',
    warn.length ? `<b>الحالة:</b> يوجد ${warn.length} ${warn.length === 1 ? 'تنبيه' : 'تنبيهات'} ⚠️` : '<b>الحالة:</b> كل شيء تمام، لا توجد مشاكل ✅', SEP];
  const tail = warn.length ? ['', SEP, '🔔 <b>يحتاج انتباه:</b>', ...warn.map(w => '• ' + esc(w))] : [];
  return head.concat(L, tail).join('\n');
}
async function sendReport(force) {
  const cfg = await kvGet('notify', {});
  if (!cfg.token || !cfg.chat) throw new Error('لم يتم ربط تيليجرام');
  if (!force && !cfg.on) return false;
  await tg(cfg, 'sendMessage', { chat_id: cfg.chat, text: await buildReport(), parse_mode: 'HTML', disable_web_page_preview: true });
  return true;
}
async function sendBackup(force) {
  const cfg = await kvGet('notify', {});
  if (!cfg.token || !cfg.chat) throw new Error('لم يتم ربط تيليجرام');
  if (!force && cfg.backup === false) return false;
  await snapshot(); health.lastBackup = Date.now();
  const day = rDay();
  const r = await pool.query(`SELECT data, n FROM backups WHERE day=$1`, [day]);
  if (!r.rows.length) throw new Error('لا توجد نسخة');
  const data = r.rows[0].data, n = r.rows[0].n;
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ app: 'qamra-pos', day, at: new Date().toISOString(), data })), { level: 9 });
  const cnt = (k) => (data[k] || []).length;
  const fd = new FormData();
  fd.append('chat_id', cfg.chat);
  fd.append('caption', `💾 نسخة احتياطية — ${dLabel(Date.now())} · ${hhmm(Date.now())}\n${n.toLocaleString('en-US')} سجل · ${(gz.length / 1048576).toFixed(2)} MB\nفواتير: ${cnt('sales')} · منتجات: ${cnt('products')} · ورديات: ${cnt('shifts')} · مصروفات: ${cnt('expenses')}\n\nللاسترجاع: الإعدادات ← استرجاع نسخة ← اختر هذا الملف`);
  fd.append('document', new Blob([gz], { type: 'application/gzip' }), `qamra-backup-${day}.json.gz`);
  const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendDocument`, { method: 'POST', body: fd });
  const j = await res.json().catch(() => ({})); if (!j.ok) throw new Error(j.description || 'Telegram HTTP ' + res.status);
  return true;
}
function scheduleReports() {
  setInterval(async () => {
    try {
      const cfg = await kvGet('notify', {}); if (!cfg.on || !cfg.token || !cfg.chat) return;
      const r = riyadh(), today = rDay();
      if (r.getUTCHours() === (cfg.hour ?? 9) && cfg.lastSent !== today) { cfg.lastSent = today; await kvSet('notify', cfg); await sendReport(); if (cfg.backup !== false) await sendBackup().catch(e => logErr('server', 'إرسال النسخة لتيليجرام: ' + e.message)); }
    } catch (e) { console.error('report', e); logErr('server', 'التقرير اليومي: ' + e.message); }
  }, 60e3).unref();
}

// ---------- helpers ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.apk': 'application/vnd.android.package-archive', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8' };
const PUBLIC_FILES = /^\/(index\.html|table\.html|sw\.js|manifest\.json|logo\.png|icon-192\.png|icon-512\.png|apple-touch-icon\.png|favicon\.ico|jsqr\.js|cd\.html|loyqr\.png|cd\.apk)$/;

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
const CDS = new Map(), CDW = new Map();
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


// ---------- Web Push (manager sale notifications) ----------
let VAPID = null;
async function vapid() {
  if (VAPID) return VAPID;
  let k = await kvGet('vapid', null);
  if (!k || !k.publicKey) { k = webpush.generateVAPIDKeys(); await kvSet('vapid', k); }
  webpush.setVapidDetails('mailto:mmrdas100@gmail.com', k.publicKey, k.privateKey); VAPID = k; return k;
}

// ---------- APNs (native iOS app push) ----------
const http2 = require('http2');
let _apnsJwt = null;
function apnsCfg() { const key = (process.env.APNS_KEY || '').replace(/\\n/g, '\n'); return key && process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID ? { key, kid: process.env.APNS_KEY_ID, team: process.env.APNS_TEAM_ID, topic: process.env.APNS_TOPIC || 'sa.shahiqamra.pos' } : null; }
function apnsToken(c) {
  if (_apnsJwt && Date.now() - _apnsJwt.at < 40 * 60e3) return _apnsJwt.t;
  const b = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const h = b({ alg: 'ES256', kid: c.kid }), pl = b({ iss: c.team, iat: Math.floor(Date.now() / 1000) });
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + pl), { key: c.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  _apnsJwt = { t: h + '.' + pl + '.' + sig, at: Date.now() }; return _apnsJwt.t;
}
function apnsSend(c, host, token, payload) {
  return new Promise(res => {
    let cl; try { cl = http2.connect('https://' + host); } catch (e) { return res({ status: 0, reason: e.message }); }
    cl.on('error', e => res({ status: 0, reason: e.message }));
    const rq = cl.request({ ':method': 'POST', ':path': '/3/device/' + token, authorization: 'bearer ' + apnsToken(c), 'apns-topic': c.topic, 'apns-push-type': 'alert', 'apns-priority': '10' });
    let st = 0, data = ''; rq.on('response', h => { st = h[':status']; }); rq.on('data', d => data += d);
    rq.on('end', () => { cl.close(); let reason = ''; try { reason = JSON.parse(data).reason || ''; } catch (e) {} res({ status: st, reason }); });
    rq.on('error', e => { cl.close(); res({ status: 0, reason: e.message }); });
    rq.end(JSON.stringify(payload));
  });
}
async function apnsPush(title, body, onlyToken) {
  const c = apnsCfg(); if (!c) return { ok: false, reason: 'APNs غير مُعد على الخادم' };
  let subs = await kvGet('apnsubs', []); if (onlyToken) subs = subs.filter(s => s.token === onlyToken);
  const payload = { aps: { alert: { title, body }, sound: 'default' } }; let last = null, dead = [];
  for (const s of subs) {
    let r = await apnsSend(c, s.sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com', s.token, payload);
    if (r.status === 400 && /BadDeviceToken|BadEnvironmentKeyInToken/.test(r.reason)) { const r2 = await apnsSend(c, s.sandbox ? 'api.push.apple.com' : 'api.sandbox.push.apple.com', s.token, payload); if (r2.status === 200) { s.sandbox = !s.sandbox; s.flip = 1; } r = r2; }
    if (r.status === 410 || (r.status === 400 && r.reason === 'BadDeviceToken')) dead.push(s.token);
    if (r.status !== 200) console.error('apns', r.status, r.reason); last = r;
  }
  if (!onlyToken && (dead.length || subs.some(s => s.flip))) { await kvSet('apnsubs', subs.filter(s => !dead.includes(s.token)).map(({ flip, ...s }) => s)); }
  return last ? { ok: last.status === 200, reason: last.reason || String(last.status) } : { ok: false, reason: 'لا يوجد جهاز' };
}
const METH = { cash: 'نقدي', card: 'شبكة', split: 'مختلط', app: 'تطبيق' };
async function pushSales(sales) {
  try {
    const subs = await kvGet('wpsubs', []); const asubs = await kvGet('apnsubs', []); if (!subs.length && !asubs.length) return; if (subs.length) await vapid();
    const today = sales[0].date; const r = await pool.query(`SELECT COALESCE(SUM((data->>'total')::numeric),0) t, COUNT(*) n FROM docs WHERE coll='sales' AND NOT del AND data->>'date'=$1`, [today]);
    const dayT = Number(r.rows[0].t).toFixed(2), dayN = r.rows[0].n;
    let dead = []; const shT = {};
    for (const sl of sales) {
      let sh = '';
      if (sl.shiftId) {
        if (!shT[sl.shiftId]) { const q = await pool.query(`SELECT COALESCE(SUM((data->>'total')::numeric),0) t, COUNT(*) n FROM docs WHERE coll='sales' AND NOT del AND data->>'shiftId'=$1`, [String(sl.shiftId)]); shT[sl.shiftId] = q.rows[0]; }
        sh = `مبيعات الوردية: ${Number(shT[sl.shiftId].t).toFixed(2)} ر.س (${shT[sl.shiftId].n} فاتورة)\n`;
      }
      const ret = sl.type === 'return'; const m = sl.method === 'app' && sl.dlv ? sl.dlv.name : (METH[sl.method] || sl.method || '');
      const items = (sl.lines || []).reduce((a, l) => a + (Number(l.qty) || 0), 0);
      const payload = JSON.stringify({ title: (ret ? '↩️ مرتجع ' : '💰 بيع جديد ') + Math.abs(Number(sl.total) || 0).toFixed(2) + ' ر.س',
        body: `${m} · ${items} صنف · ${sl.user || ''}${sl.orderType ? ' · ' + sl.orderType : ''}\n${sh}مبيعات اليوم: ${dayT} ر.س (${dayN} فاتورة)`, tag: 'sale-' + sl.id, url: '/?p=' });
      if (asubs.length) { const pj = JSON.parse(payload); apnsPush(pj.title, pj.body).catch(() => {}); }
      for (const s of subs) {
        if (s.min && !ret && Math.abs(Number(sl.total) || 0) < s.min) continue;
        try { await webpush.sendNotification(s.sub, payload, { TTL: 3600, urgency: 'high' }); }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) dead.push(s.sub.endpoint); else console.error('wpush', e.statusCode || e.message); }
      }
    }
    if (dead.length) await kvSet('wpsubs', subs.filter(s => !dead.includes(s.sub.endpoint)));
  } catch (e) { console.error('pushSales', e.message); }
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
  // ---- add-only expense (same key); cannot edit or delete ----
  if (p === '/api/xexpense' && req.method === 'POST') {
    // accepts REPORT_KEY (user "Claude") or any EXPENSE_KEYS entry "label:key,label2:key2" (add-only keys)
    const k = String(req.headers['x-report-key'] || req.headers['x-expense-key'] || '');
    const eq = (a, b) => a.length >= 24 && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    let who = eq(process.env.REPORT_KEY || '', k) ? 'Claude' : null;
    if (!who) for (const pair of String(process.env.EXPENSE_KEYS || '').split(',')) { const i = pair.indexOf(':'); if (i > 0 && eq(pair.slice(i + 1).trim(), k)) { who = pair.slice(0, i).trim(); break; } }
    if (!who) { limited('rep:' + ip(req), 5, 600e3); return send(res, 401, { error: 'unauthorized' }); }
    if (limited('xexp:' + ip(req), 30, 3600e3)) return send(res, 429, { error: 'too many' });
    const b = await body(req); const amount = Math.round(Number(b.amount) * 100) / 100;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const name = str(b.name, 200).trim(), cat = str(b.cat, 60).trim() || 'مصروفات نثرية', method = ['cash', 'card', 'transfer'].includes(b.method) ? b.method : 'card';
    if (!name || !(amount > 0 && amount < 100000)) return send(res, 400, { error: 'name and amount required' });
    const vat = b.vat === true ? Math.round(amount * 15 / 115 * 100) / 100 : (Number(b.vat) > 0 && Number(b.vat) < amount ? Math.round(Number(b.vat) * 100) / 100 : 0);
    const now = Date.now();
    const e = { id: now.toString(36) + crypto.randomBytes(3).toString('hex'), date, name, cat, method, amount, vat, fromDrawer: false, shiftId: null, note: str(b.note, 300), user: who, at: new Date(now).toISOString(), _u: now };
    if (b.dryRun === true) return send(res, 200, { ok: true, dryRun: true, expense: e });
    await upsert(pool, 'expenses', e); notify(); console.log('XEXP', who, e.id, date, amount, name);
    return send(res, 200, { ok: true, expense: e });
  }
  // ---- read-only report (key in REPORT_KEY env, sent as X-Report-Key) ----
  if (p === '/api/xreport' && req.method === 'GET') {
    const K = process.env.REPORT_KEY || '', k = String(req.headers['x-report-key'] || '');
    if (K.length < 24 || k.length !== K.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(K))) { limited('rep:' + ip(req), 5, 600e3); return send(res, 401, { error: 'unauthorized' }); }
    if (limited('repok:' + ip(req), 60, 600e3)) return send(res, 429, { error: 'too many' });
    const toUtc = v => { const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(v || ''); if (!m) return null; return new Date(Date.parse(`${m[1]}T${m[2] || '00'}:${m[3] || '00'}:00+03:00`)).toISOString(); };
    const nowR = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const from = toUtc(url.searchParams.get('from')) || toUtc(nowR), to = toUtc(url.searchParams.get('to')) || new Date().toISOString();
    const q = async (coll) => (await pool.query(`SELECT data FROM docs WHERE coll=$1 AND NOT del AND data->>'at' >= $2 AND data->>'at' < $3`, [coll, from, to])).rows.map(r => r.data);
    const sales = await q('sales'), exps = await q('expenses'), mv = await q('cashmv');
    const r2 = x => Math.round(x * 100) / 100, tot = (a, f) => r2(a.reduce((s, x) => s + (Number(f(x)) || 0), 0));
    const sum = a => ({ n: a.filter(x => x.type !== 'return').length, returns: a.filter(x => x.type === 'return').length, total: tot(a, x => x.total), cash: tot(a, x => x.pay && x.pay.cash), card: tot(a, x => x.pay && x.pay.card), app: tot(a, x => x.pay && x.pay.app), disc: tot(a, x => x.disc), vat: tot(a, x => x.vat) });
    const byShift = {}, byHour = {};
    for (const x of sales) { (byShift[x.shiftId || '-'] = byShift[x.shiftId || '-'] || []).push(x); const h = new Date(Date.parse(x.at) + 3 * 3600e3).toISOString().slice(0, 13).replace('T', ' '); byHour[h] = r2((byHour[h] || 0) + (Number(x.total) || 0)); }
    const shIds = Object.keys(byShift).filter(x => x !== '-');
    const shDocs = shIds.length ? (await pool.query(`SELECT data FROM docs WHERE coll='shifts' AND id = ANY($1)`, [shIds])).rows.map(r => r.data) : [];
    const shifts = Object.entries(byShift).map(([id, a]) => { const d = shDocs.find(s => String(s.id) === id) || {}; return { id, user: d.user || d.openedBy || null, openedAt: d.openedAt || d.at || null, closedAt: d.closedAt || null, ...sum(a) }; });
    const top = {}; for (const x of sales) for (const l of (x.lines || [])) { const n = (l.name || '') + (l.size ? ' ' + l.size : ''); top[n] = top[n] || { qty: 0, total: 0 }; top[n].qty += Number(l.qty) || 0; top[n].total = r2(top[n].total + (Number(l.total != null ? l.total : (l.price || 0) * (l.qty || 0)) || 0)); }
    return send(res, 200, { from, to, sales: sum(sales), shifts, byHour, top: Object.entries(top).sort((a, b) => b[1].qty - a[1].qty).slice(0, 30),
      expenses: { total: tot(exps, x => x.amount), fromDrawer: tot(exps.filter(x => x.fromDrawer), x => x.amount), items: exps.map(x => ({ at: x.at, name: x.name, cat: x.cat, amount: x.amount, method: x.method, fromDrawer: !!x.fromDrawer, user: x.user })) },
      drawer: { out: tot(mv.filter(x => x.type === 'out'), x => x.amount), in: tot(mv.filter(x => x.type === 'in'), x => x.amount), items: mv.map(x => ({ at: x.at, type: x.type, amount: x.amount, reason: x.reason, user: x.user })) } });
  }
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
  if ((m = p.match(/^\/api\/dlv\/hook\/([a-z]{2,8})\/([A-Za-z0-9_-]{16,64})$/)) && req.method === 'POST') {
    const src = m[1]; const P = DLV.PLATFORMS[src];
    if (!P) return send(res, 404, { error: 'unknown platform' });
    if (limited('dlv:' + src, 120, 60e3)) return send(res, 429, { error: 'rate' });
    const cfg = await kvGet('dlv', {}); const c = (cfg.platforms || {})[src] || {};
    const okS = c.secret && c.secret.length === m[2].length && crypto.timingSafeEqual(Buffer.from(c.secret), Buffer.from(m[2]));
    if (!okS) return send(res, 401, { error: 'bad secret' });
    let b; try { b = await body(req); } catch (e) { return send(res, 400, { error: 'bad json' }); }
    const n = DLV.normalize(src, b);
    if (!n.items.length) { console.log('DLV ping', src, JSON.stringify(b).slice(0, 300)); return send(res, 200, { ok: true }); }
    if (c.on === false) { logErr('delivery', P.name + ': طلب وصل والمنصة موقوفة'); return send(res, 200, { ok: true, ignored: true }); }
    const id = 'd' + crypto.createHash('sha1').update(src + '|' + (n.extId || n.ext || JSON.stringify(n.items))).digest('hex').slice(0, 19);
    const ex = await pool.query(`SELECT 1 FROM docs WHERE coll='orders' AND id=$1`, [id]);
    if (ex.rows.length) return send(res, 200, { ok: true, dup: true });
    const now = Date.now();
    await upsert(pool, 'orders', { id, src, srcName: P.name, ...n, status: 'new', ts: now, _u: now, raw: JSON.stringify(b).slice(0, 20000) });
    notify();
    return send(res, 200, { ok: true, id });
  }
  if (p === '/api/calls' && req.method === 'POST') {
    const b = await body(req); const table = Number(b.table);
    if (!isInt(table, 1, 200)) return send(res, 400, { error: 'bad table' });
    if (limited('call:' + ip(req), 3, 5 * 60e3)) return send(res, 429, { error: 'تم إرسال النداء' });
    const now = Date.now();
    await upsert(pool, 'calls', { id: crypto.randomBytes(10).toString('hex'), table, status: 'new', ts: now, _u: now }); notify();
    return send(res, 200, { ok: true });
  }

  // ---- customer display relay (public read, no PII) ----
  if (p === '/api/cd/stream' && req.method === 'GET') {
    const dev = str(url.searchParams.get('dev') || 'A', 4);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' });
    const cur = CDS.get(dev); res.write('retry: 2000\ndata: ' + JSON.stringify(cur ? cur.d : { t: 'idle' }) + '\n\n');
    let set = CDW.get(dev); if (!set) CDW.set(dev, set = new Set()); set.add(res); console.log('CD viewer', dev, set.size);
    const ka = setInterval(() => { try { res.write(': k\n\n'); } catch (e) {} }, 25000);
    req.on('close', () => { set.delete(res); clearInterval(ka); });
    return;
  }
  if (p === '/api/cd' && req.method === 'GET') { const cur = CDS.get(str(url.searchParams.get('dev') || 'A', 4)); return send(res, 200, cur ? cur.d : { t: 'idle' }); }
  if (p === '/api/cd/ads' && req.method === 'GET') {
    const c = await kvGet('cdads', {}); res.setHeader('access-control-allow-origin', '*');
    return send(res, 200, { ads: (c.ads || []).filter(a => a.on !== false), builtin: c.builtin || {}, dur: c.dur || 8 });
  }
  if ((m = p.match(/^\/api\/cd\/img\/([a-z0-9]{6,24})$/)) && req.method === 'GET') {
    const d = await kvGet('cdimg:' + m[1], null); if (!d || typeof d !== 'string') return send(res, 404, { error: 'nf' });
    const i = d.indexOf(','); const mime = d.slice(5, d.indexOf(';'));
    res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=31536000, immutable' }); return res.end(Buffer.from(d.slice(i + 1), 'base64'));
  }
  // ---- authenticated ----
  const who = authOf(req, url);
  if (!who) return send(res, 401, { error: 'unauthorized' });

  if (p === '/api/cd/ads/admin' && req.method === 'GET') { const c = await kvGet('cdads', {}); return send(res, 200, { ads: c.ads || [], builtin: c.builtin || {}, dur: c.dur || 8 }); }
  if (p === '/api/cd/ads' && req.method === 'POST') {
    const b = await body(req); const c = await kvGet('cdads', {}); c.ads = c.ads || [];
    if (b.op === 'add' && typeof b.img === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(b.img) && b.img.length < 6e6) {
      if (c.ads.length >= 15) return send(res, 400, { error: 'الحد 15 إعلان' });
      const id = crypto.randomBytes(6).toString('hex'); await kvSet('cdimg:' + id, b.img);
      c.ads.push({ id, title: str(b.title, 80), sub: str(b.sub, 120), on: true });
    } else if (b.op === 'del') { c.ads = c.ads.filter(a => a.id !== b.id); await pool.query('DELETE FROM kv WHERE k=$1', ['cdimg:' + str(b.id, 24)]); }
    else if (b.op === 'set') { const a = c.ads.find(x => x.id === b.id); if (a) { if (typeof b.on === 'boolean') a.on = b.on; if (typeof b.title === 'string') a.title = str(b.title, 80); if (typeof b.sub === 'string') a.sub = str(b.sub, 120); } }
    else if (b.op === 'move') { const i = c.ads.findIndex(x => x.id === b.id), j = i + (b.dir > 0 ? 1 : -1); if (i >= 0 && j >= 0 && j < c.ads.length) [c.ads[i], c.ads[j]] = [c.ads[j], c.ads[i]]; }
    else if (b.op === 'builtin') { c.builtin = { ...(c.builtin || {}), ...(b.builtin || {}) }; if (b.dur) c.dur = Math.max(4, Math.min(30, +b.dur || 8)); }
    else return send(res, 400, { error: 'bad op' });
    await kvSet('cdads', c); const msg = 'event: ads\ndata: 1\n\n'; for (const set of CDW.values()) for (const r of set) { try { r.write(msg); } catch (e) {} }
    return send(res, 200, { ok: true, ads: c.ads, builtin: c.builtin || {}, dur: c.dur || 8 });
  }
  if (p === '/api/cd' && req.method === 'POST') {
    const b = await body(req); const dev = str(b.dev || 'A', 4); const d = b.d && typeof b.d === 'object' ? b.d : { t: 'idle' };
    if (Array.isArray(d.lines)) d.lines = d.lines.slice(0, 60).map(l => ({ name: str(l.name, 80), qty: +l.qty || 0, amt: +l.amt || 0 }));
    CDS.set(dev, { d, at: Date.now() }); console.log('CD post', dev, d.t, (d.lines || []).length, 'viewers', (CDW.get(dev) || new Set()).size); const msg = 'data: ' + JSON.stringify(d) + '\n\n';
    for (const r of CDW.get(dev) || []) { try { r.write(msg); } catch (e) {} }
    return send(res, 200, { ok: true, viewers: (CDW.get(dev) || new Set()).size });
  }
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
    return send(res, 200, { orders: r.rows.filter(x => x.coll === 'orders').map(x => { const { raw, ...d } = x.data; return d; }), calls: r.rows.filter(x => x.coll === 'calls').map(x => x.data) });
  }
  if (p === '/api/apns/sub' && req.method === 'POST') {
    const b = await body(req); const token = str(b.token, 200); if (!/^[0-9a-f]{32,200}$/i.test(token)) return send(res, 400, { error: 'bad token' });
    let subs = (await kvGet('apnsubs', [])).filter(s => s.token !== token); if (!b.off) subs.push({ token, label: str(b.label, 40), at: Date.now() });
    await kvSet('apnsubs', subs.slice(-20)); return send(res, 200, { ok: true, n: subs.length, ready: !!apnsCfg() });
  }
  if (p === '/api/apns/test' && req.method === 'POST') { const b = await body(req); return send(res, 200, await apnsPush('🔔 شاهي قمرا', 'الإشعارات شغالة ✓ — بيوصلك إشعار مع كل بيع', str(b.token, 200))); }
  if (p === '/api/apns/status' && req.method === 'GET') { return send(res, 200, { ready: !!apnsCfg(), n: (await kvGet('apnsubs', [])).length }); }
  if (p === '/api/wpush/key' && req.method === 'GET') { const k = await vapid(); const subs = await kvGet('wpsubs', []); return send(res, 200, { key: k.publicKey, n: subs.length }); }
  if (p === '/api/wpush/sub' && req.method === 'POST') {
    const b = await body(req); if (!b.sub || !b.sub.endpoint || !/^https:\/\//.test(b.sub.endpoint)) return send(res, 400, { error: 'bad sub' });
    let subs = (await kvGet('wpsubs', [])).filter(s => s.sub.endpoint !== b.sub.endpoint);
    if (!b.off) subs.push({ sub: b.sub, label: str(b.label, 40), min: Math.max(0, +b.min || 0), at: Date.now() });
    await kvSet('wpsubs', subs.slice(-20)); return send(res, 200, { ok: true, n: subs.length });
  }
  if (p === '/api/wpush/test' && req.method === 'POST') {
    const b = await body(req); const subs = await kvGet('wpsubs', []); const s = subs.find(x => x.sub.endpoint === (b.endpoint || '')); if (!s) return send(res, 404, { error: 'هذا الجهاز غير مشترك' });
    await vapid(); try { await webpush.sendNotification(s.sub, JSON.stringify({ title: '🔔 شاهي قمرا', body: 'الإشعارات شغالة ✓ — بيوصلك إشعار مع كل بيع', tag: 'test', url: '/' })); return send(res, 200, { ok: true }); }
    catch (e) { return send(res, 200, { ok: false, error: String(e.statusCode || e.message) }); }
  }
  if (p === '/api/dlv/config' && req.method === 'GET') {
    const cfg = await kvGet('dlv', {}); const base = 'https://' + (req.headers['x-forwarded-host'] || req.headers.host);
    return send(res, 200, { platforms: Object.entries(DLV.PLATFORMS).map(([k, P]) => { const c = (cfg.platforms || {})[k] || {}; return { k, name: P.name, color: P.color, on: c.on !== false && !!c.secret, hook: c.secret ? `${base}/api/dlv/hook/${k}/${c.secret}` : '', apiBase: c.apiBase || '', hasKey: !!c.apiKey }; }) });
  }
  if (p === '/api/dlv/config' && req.method === 'POST') {
    const b = await body(req); if (!DLV.PLATFORMS[b.src]) return send(res, 400, { error: 'unknown platform' });
    const cfg = await kvGet('dlv', {}); cfg.platforms = cfg.platforms || {}; const c = cfg.platforms[b.src] = cfg.platforms[b.src] || {};
    if (b.regen || !c.secret) c.secret = DLV.newSecret();
    if (typeof b.on === 'boolean') c.on = b.on;
    if (typeof b.apiBase === 'string') c.apiBase = str(b.apiBase, 300).trim();
    if (typeof b.apiKey === 'string' && b.apiKey.trim()) c.apiKey = str(b.apiKey, 500).trim();
    await kvSet('dlv', cfg); return send(res, 200, { ok: true });
  }
  if (p === '/api/dlv/test' && req.method === 'POST') {
    const b = await body(req); const P = DLV.PLATFORMS[b.src]; if (!P) return send(res, 400, { error: 'unknown platform' });
    const now = Date.now(); const n = DLV.normalize(b.src, { displayId: 'TEST-' + String(now).slice(-4), customer: { name: 'طلب تجربة' }, note: 'هذا طلب تجريبي', total: 27, items: [{ name: 'كوب شاهي قمرا Qamra Tea Cup', quantity: 2, price: 6 }, { name: 'ابريق شاهي احمر  Red Tea Pot', quantity: 1, price: 15, comment: 'سكر خفيف' }] });
    await upsert(pool, 'orders', { id: 'd' + crypto.randomBytes(9).toString('hex'), src: b.src, srcName: P.name, ...n, test: true, status: 'new', ts: now, _u: now }); notify();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/dlv/action' && req.method === 'POST') {
    const b = await body(req); const r = await pool.query(`SELECT data FROM docs WHERE coll='orders' AND id=$1`, [str(b.id, 40)]);
    if (!r.rows.length || !r.rows[0].data.src) return send(res, 404, { error: 'not found' });
    const o = r.rows[0].data; if (o.test) return send(res, 200, { sent: false, reason: 'طلب تجربة' });
    try { return send(res, 200, await DLV.outbound(await kvGet('dlv', {}), o.src, o, str(b.action, 20))); } catch (e) { logErr('delivery', e.message); return send(res, 200, { sent: false, reason: e.message }); }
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
    return send(res, 200, { on: !!c.on, backup: c.backup !== false, hour: c.hour ?? 9, chat: c.chat || '', hasToken: !!c.token, lastSent: c.lastSent || '' });
  }
  if (p === '/api/notify' && req.method === 'POST') {
    const b = await body(req); const c = await kvGet('notify', {});
    if (typeof b.token === 'string' && b.token.trim()) c.token = str(b.token, 100).trim();
    if (b.chat != null) c.chat = str(String(b.chat), 40).trim();
    if (b.on != null) c.on = !!b.on;
    if (b.backup != null) c.backup = !!b.backup;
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
  if (p === '/api/notify/backup' && req.method === 'POST') {
    try { await sendBackup(true); return send(res, 200, { ok: true }); } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (p === '/api/notify/preview' && req.method === 'GET') return send(res, 200, { text: await buildReport() });
  if (p === '/api/notify/test' && req.method === 'POST') {
    try { await sendReport(true); return send(res, 200, { ok: true }); } catch (e) { return send(res, 400, { error: e.message }); }
  }
  // ---- loyalty (WallaQamra) proxy: the key stays on the server ----
  if (p === '/api/loyalty/status' && req.method === 'GET') return send(res, 200, { on: !!(process.env.LOYALTY_URL && process.env.LOYALTY_KEY) });
  if ((m = p.match(/^\/api\/loyalty\/(lookup|earn|redeem|refund)$/)) && req.method === 'POST') {
    const base = (process.env.LOYALTY_URL || '').replace(/\/$/, ''), key = process.env.LOYALTY_KEY || '';
    if (!base || !key) return send(res, 503, { error: 'نظام الولاء غير مربوط' });
    const b = await body(req);
    try {
      const r = await fetch(`${base}/api/cashier/${m[1]}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pos-key': key, 'x-real-ip': ip(req) }, body: JSON.stringify(b), signal: AbortSignal.timeout(12000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) { const st = r.status === 401 || r.status === 403 ? 424 : (r.status >= 400 ? r.status : 400); if (st === 424) logErr('server', 'الولاء رفض الربط: ' + ((j.error && j.error.message) || r.status)); return send(res, st, { error: (j.error && j.error.message) || ('الولاء: HTTP ' + r.status), code: j.error && j.error.code }); }
      return send(res, 200, j.data || {});
    } catch (e) { logErr('server', 'الولاء: ' + e.message); return send(res, 502, { error: 'تعذّر الاتصال بنظام الولاء', code: 'NETWORK' }); }
  }
  if (p === '/api/push' && req.method === 'POST') {
    const b = await body(req);
    if (!Array.isArray(b.docs)) return send(res, 400, { error: 'docs required' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sIds = b.docs.filter(x => x && x.c === 'sales' && x.d && x.d.id != null && !x.d._del).map(x => String(x.d.id));
      const had = sIds.length ? new Set((await client.query(`SELECT id FROM docs WHERE coll='sales' AND id = ANY($1)`, [sIds])).rows.map(r => r.id)) : new Set();
      var newSales = b.docs.filter(x => x && x.c === 'sales' && x.d && x.d.id != null && !x.d._del && !had.has(String(x.d.id)) && Date.now() - Date.parse(x.d.at || 0) < 6 * 3600e3).map(x => x.d);
      for (const x of b.docs) { if (!x || !x.c || !x.d || x.d.id == null || !/^[a-z]{2,20}$/.test(x.c)) continue; await upsert(client, x.c, x.d); }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    if (b.docs.some(x => x && /^(cats|products|meta)$/.test(x.c))) menuCache = null;
    notify();
    if (newSales && newSales.length) pushSales(newSales);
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
