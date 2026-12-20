module.exports = async (pool) => {
  const r = await pool.query(`SELECT coll, count(*) n FROM docs WHERE NOT del GROUP BY coll`);
  console.log('ANALYTICS5 COLLS', JSON.stringify(r.rows));
  const e = await pool.query(`SELECT data FROM docs WHERE coll IN ('expenses','exp','expense') AND NOT del`);
  const rows = e.rows.map(x => { const d = x.data; return [d.date || (d.at || '').slice(0, 10), d.cat || d.category || '', d.name || d.desc || d.note || d.title || '', +(d.amount || d.total || d.value || 0)]; });
  const s = JSON.stringify(rows); for (let i = 0; i < s.length; i += 3000) console.log('ANALYTICS5', String(i / 3000).padStart(3, '0'), s.slice(i, i + 3000));
  if (e.rows[0]) console.log('ANALYTICS5 SAMPLE', JSON.stringify(e.rows[0].data).slice(0, 600));
  console.log('ANALYTICS5 END');
};
