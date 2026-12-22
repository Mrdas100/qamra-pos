module.exports = async (pool, upsert) => {
  const { classify } = require('./expcls');
  const r = await pool.query(`SELECT data FROM docs WHERE coll='expenses' AND NOT del`); let n = 0; const now = Date.now();
  for (const { data } of r.rows) {
    if (data.oldCat) continue; const nc = classify(data.cat, data.name);
    if (nc !== data.cat) { await upsert(pool, 'expenses', { ...data, oldCat: data.cat || '', cat: nc, _u: now }); n++; }
  }
  console.log('FIX2 reclassified', n, 'of', r.rows.length);
};
