// One-off read-only analytics dump to logs (removed after the study).
module.exports = async function dump(pool) {
  const rows = (await pool.query(`SELECT coll, data FROM docs WHERE NOT del AND coll IN ('hist','pday','arch','sales')`)).rows;
  const out = { days: [], hours: {}, wd: {}, dayspan: {}, prod90: {}, prod365: {}, cat365: {} };
  const H = (t) => new Date(Date.parse(t) + 3 * 3600e3);
  const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
  const ago = (d, n) => (Date.parse(today) - Date.parse(d)) / 864e5 <= n;
  for (const { coll, data: d } of rows) {
    if (coll === 'hist') out.days.push([d.date, Math.round(d.tot), d.cnt, Math.round(d.cash || 0), Math.round(d.card || 0)]);
    if (coll === 'pday') {
      const items = typeof d.items === 'string' ? JSON.parse(d.items) : d.items || [];
      for (const [name, cat, q, r, amt] of items) {
        if (ago(d.date, 365)) { const p = out.prod365[name] = out.prod365[name] || [cat, 0, 0]; p[1] += q; p[2] += amt; out.cat365[cat] = (out.cat365[cat] || 0) + amt; }
        if (ago(d.date, 90)) { const p = out.prod90[name] = out.prod90[name] || [cat, 0, 0]; p[1] += q; p[2] += amt; }
      }
    }
    const addInv = (iso, tot) => {
      const t = H(iso), h = t.getUTCHours(), w = t.getUTCDay();
      // business day: before 05:00 counts to previous day
      const bd = new Date(t.getTime() - 5 * 3600e3).toISOString().slice(0, 10);
      const hk = out.hours[h] = out.hours[h] || [0, 0]; hk[0]++; hk[1] += tot;
      const bw = new Date(t.getTime() - 5 * 3600e3).getUTCDay();
      const wk = out.wd[bw] = out.wd[bw] || [0, 0]; wk[0]++; wk[1] += tot;
      const mins = (t.getUTCHours() * 60 + t.getUTCMinutes() - 300 + 1440) % 1440; // minutes since 05:00
      const s = out.dayspan[bd] = out.dayspan[bd] || [9999, -1]; if (mins < s[0]) s[0] = mins; if (mins > s[1]) s[1] = mins;
    };
    if (coll === 'arch') { const inv = typeof d.inv === 'string' ? JSON.parse(d.inv) : d.inv || []; for (const x of inv) if (!x[4]) addInv(x[1], +x[2] || 0); }
    if (coll === 'sales' && d.type === 'sale') addInv(d.at, +d.total || 0);
  }
  out.days.sort((a, b) => a[0].localeCompare(b[0]));
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1][2] - a[1][2]).slice(0, n).map(([k, v]) => [k.slice(0, 40), v[0], v[1], Math.round(v[2])]);
  out.prod365 = top(out.prod365, 45); out.prod90 = top(out.prod90, 30);
  for (const k in out.hours) out.hours[k][1] = Math.round(out.hours[k][1]);
  for (const k in out.wd) out.wd[k][1] = Math.round(out.wd[k][1]);
  for (const k in out.cat365) out.cat365[k] = Math.round(out.cat365[k]);
  const spans = Object.entries(out.dayspan).sort().slice(-120);
  out.dayspan = spans.map(([d, [a, b]]) => [d, a, b]);
  const s = JSON.stringify(out);
  for (let i = 0; i < s.length; i += 6000) console.log('ANALYTICS ' + (i / 6000) + ' ' + s.slice(i, i + 6000));
  console.log('ANALYTICS END ' + Math.ceil(s.length / 6000));
};
