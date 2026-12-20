module.exports = async (pool) => {
  const r = await pool.query(`SELECT data FROM docs WHERE coll='sales' AND NOT del AND data->>'type'='sale'`);
  let st = { inv: r.rows.length, hive: 0, hiveAlone: 0, hivePot: 0, hiveOther: 0, hiveQty: 0, qAlone: 0, qPot: 0, qOther: 0, byType: {} };
  for (const { data: s } of r.rows) {
    const L = s.lines || []; const hv = L.filter(l => /خلية/.test(l.name || '')); if (!hv.length) continue;
    const q = hv.reduce((a, l) => a + (+l.qty || 0), 0); st.hive++; st.hiveQty += q;
    const pot = L.some(l => /ابريق|Pot|شاهي (احمر|بخار|عراقي|حليب|كرك|مغربي|طايفي|لبتون)|بابونج|يانسون|زنجبيل|عدني/.test(l.name || '') && !/كوب|Cup/.test(l.name || ''));
    const others = L.filter(l => !/خلية/.test(l.name || '')).length;
    if (pot) { st.hivePot++; st.qPot += q; } else if (!others) { st.hiveAlone++; st.qAlone += q; } else { st.hiveOther++; st.qOther += q; }
    const t = s.orderType || '?'; st.byType[t] = (st.byType[t] || 0) + q;
  }
  console.log('ANALYTICS4', JSON.stringify(st));
};
