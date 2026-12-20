module.exports = async (pool) => {
  const r = await pool.query(`SELECT data FROM docs WHERE coll='products' AND NOT del`);
  const out = r.rows.map(x => [x.data.name, x.data.price, (x.data.sizes || []).map(z => [z.name, z.price]), x.data.active !== false]);
  const s = JSON.stringify(out); for (let i = 0; i < s.length; i += 3000) console.log('ANALYTICS3', String(i / 3000).padStart(3, '0'), s.slice(i, i + 3000));
  console.log('ANALYTICS3 END');
};
