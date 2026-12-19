// One-off read-only analytics (pots vs cups); removed after the study.
module.exports = async function dump(pool) {
  const rows = (await pool.query(`SELECT data FROM docs WHERE NOT del AND coll='pday'`)).rows;
  const m = {}, names = {};
  const kind = (n) => /-.*\s[SML]$/.test(n.trim()) ? 'pot' : (/(SMALL|LARGE)$/.test(n.trim()) || /كوب قزاز/.test(n)) ? 'cup' : /الشاي/.test('') ? 'x' : 'other';
  for (const { data: d } of rows) {
    const items = typeof d.items === 'string' ? JSON.parse(d.items) : d.items || [];
    const k = d.date.slice(0, 7); const o = m[k] = m[k] || { pot: [0, 0], cup: [0, 0], other: [0, 0], days: 0, potDays: 0 }; o.days++;
    let dp = 0;
    for (const [name, cat, q, r, amt] of items) { const t = kind(name); o[t][0] += q; o[t][1] += amt; if (t === 'pot') dp += amt; if (t !== 'other') names[name] = (names[name] || 0) + amt; }
  }
  for (const k in m) for (const t of ['pot', 'cup', 'other']) m[k][t][1] = Math.round(m[k][t][1]);
  const top = Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([n, v]) => [n.slice(0, 45), Math.round(v)]);
  // day-level: pot revenue vs other revenue correlation
  const days = rows.map(({ data: d }) => { const items = typeof d.items === 'string' ? JSON.parse(d.items) : d.items || []; let p = 0, c = 0, o = 0; for (const [n, , , , a] of items) { const t = kind(n); if (t === 'pot') p += a; else if (t === 'cup') c += a; else o += a; } return [d.date, Math.round(p), Math.round(c), Math.round(o)]; });
  const s = JSON.stringify({ m, top, days });
  for (let i = 0; i < s.length; i += 6000) console.log('ANALYTICS2 ' + (i / 6000) + ' ' + s.slice(i, i + 6000));
  console.log('ANALYTICS2 END ' + Math.ceil(s.length / 6000));
};
