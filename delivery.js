// طلبات تطبيقات التوصيل (كيتا، هنقرستيشن، جاهز، مرسول، تويو، ذا شيفز) → شاشة الكاشير مباشرة.
// كل منصة لها رابط Webhook سري خاص. الطلب يُحفظ في coll='orders' مع src=المنصة ويظهر كنافذة منبثقة بنغمة خاصة.
// ملاحظة: صيغ المنصات تختلف؛ normalize() مرن، والطلب الخام يُحفظ (raw) لضبط المحوّل بدقة بعد استلام وثائق كل منصة.
const crypto = require('crypto');

const PLATFORMS = {
  keeta:  { name: 'كيتا',       color: '#FFD100' },
  hs:     { name: 'هنقرستيشن',  color: '#FF6B00' },
  jahez:  { name: 'جاهز',       color: '#E30613' },
  mrsool: { name: 'مرسول',      color: '#00A859' },
  toyou:  { name: 'تويو',       color: '#7B2CBF' },
  chefz:  { name: 'ذا شيفز',    color: '#1E1E1E' },
};

const pick = (o, keys) => { for (const k of keys) { const v = k.split('.').reduce((a, x) => (a == null ? a : a[x]), o); if (v != null && v !== '') return v; } return null; };
const num = v => { if (v == null) return 0; if (typeof v === 'object') v = pick(v, ['value', 'amount', 'total']); const n = Number(v); return Number.isFinite(n) ? n : 0; };
const s = (v, n) => String(v == null ? '' : v).slice(0, n);

function findItems(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 3) return null;
  for (const k of ['items', 'products', 'orderItems', 'order_items', 'lines', 'cart', 'dishes']) if (Array.isArray(o[k]) && o[k].length) return o[k];
  for (const v of Object.values(o)) if (v && typeof v === 'object' && !Array.isArray(v)) { const r = findItems(v, depth + 1); if (r) return r; }
  return null;
}

/** يحوّل أي payload لطلب موحّد */
function normalize(src, b) {
  const o = b && typeof b === 'object' ? (b.order && typeof b.order === 'object' ? { ...b, ...b.order } : b) : {};
  const items = (findItems(o) || []).slice(0, 60).map(i => {
    const qty = Math.max(1, Math.min(99, parseInt(pick(i, ['quantity', 'qty', 'count', 'amount']), 10) || 1));
    const opts = pick(i, ['options', 'modifiers', 'addons', 'toppings', 'extras']);
    const optTxt = Array.isArray(opts) ? opts.map(x => (typeof x === 'string' ? x : pick(x, ['name', 'title']))).filter(Boolean).join('، ') : '';
    const note = [s(pick(i, ['note', 'notes', 'comment', 'observations', 'specialInstructions', 'special_request']), 120), optTxt].filter(Boolean).join(' — ');
    const unit = num(pick(i, ['unitPrice', 'unit_price', 'price.unit', 'price', 'item_price']));
    return { name: s(pick(i, ['name', 'title', 'product_name', 'productName', 'item_name', 'description']), 120) || 'صنف', qty, note: note.slice(0, 160), ext: s(pick(i, ['externalCode', 'external_id', 'sku', 'plu', 'id', 'productId']), 60), unit };
  });
  return {
    ext: s(pick(o, ['displayId', 'display_id', 'shortCode', 'code', 'orderNumber', 'order_number', 'orderId', 'order_id', 'id']), 60),
    extId: s(pick(o, ['id', 'orderId', 'order_id', 'uuid']), 80),
    customer: s(pick(o, ['customer.name', 'customer.firstName', 'customer_name', 'customerName', 'client.name']), 60),
    note: s(pick(o, ['note', 'notes', 'comment', 'specialInstructions', 'special_instructions', 'remarks']), 200),
    total: Math.round(num(pick(o, ['total.orderAmount', 'total', 'totalPrice', 'total_price', 'grandTotal', 'price.grandTotal', 'amount', 'subtotal'])) * 100) / 100,
    pickup: s(pick(o, ['pickupTime', 'pickup_time', 'estimatedPickupTime', 'delivery.estimatedPickupTime']), 40),
    items,
  };
}

/** إرسال حالة الطلب للمنصة (قبول/رفض/جاهز). يُفعّل لكل منصة بعد استلام وثائقها ومفاتيحها. */
async function outbound(cfg, src, order, action) {
  const c = (cfg.platforms || {})[src] || {};
  if (!c.apiBase || !c.apiKey) return { sent: false, reason: 'غير مربوط بعد — حدّث الحالة من تطبيق المنصة' };
  // TODO لكل منصة: المسار وطريقة التوقيع حسب وثائقها الرسمية
  return { sent: false, reason: 'محوّل ' + (PLATFORMS[src] || {}).name + ' بانتظار الوثائق' };
}

function newSecret() { return crypto.randomBytes(18).toString('base64url'); }

module.exports = { PLATFORMS, normalize, outbound, newSecret };
