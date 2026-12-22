module.exports = async (pool, upsert) => {
  const r = await pool.query(`SELECT data FROM docs WHERE coll='expenses' AND NOT del AND data->>'date'='2026-12-09' AND data->>'name'='إيجار سكن' AND (data->>'amount')::numeric=8945`);
  for (const { data } of r.rows) { await upsert(pool, 'expenses', { ...data, name: 'باقي قسط الإيجار (أكتوبر – ديسمبر)', _u: Date.now() }); console.log('FIX1 renamed', data.id); }
  console.log('FIX1 done', r.rows.length);
};
