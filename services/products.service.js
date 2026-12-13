const db = require('../config/firebase');

const P = () => process.env.PRODUCTS_COLLECTION || 'products';
const C = () => process.env.COLLECTIONS_COLLECTION || 'collections';
const FALLBACK_TTL = 30 * 60 * 1000; // meta paoa na gele 30 minute por reload
const gap = () => Number(process.env.CACHE_CHECK_GAP_MS ?? 30000); // meta bar bar check na korar bidhi

const cache = { products: [], collections: [], version: null, loadedAt: 0, checkedAt: 0, loads: 0, lastCheck: 'এখনো লোড হয়নি' };
let loading = null;

const stamp = (v) => (v == null ? null : String(v.toMillis ? v.toMillis() : v));

/**
 * "meta" = meta/products document-er version ba updatedAt.
 * Admin panel product bodlale ei doc update korbe.
 * Doc na thakle product-er sobcheye notun updatedAt dekhe.
 */
async function readVersion() {
  try {
    const m = await db.collection('meta').doc('products').get();
    if (m.exists) {
      const d = m.data();
      const v = stamp(d.version ?? d.updatedAt);
      if (v) return v;
    }
  } catch (_) { /* porer upay */ }
  try {
    const q = await db.collection(P()).orderBy('updatedAt', 'desc').limit(1).get();
    if (q.docs?.length) {
      const v = stamp(q.docs[0].data().updatedAt);
      if (v) return v;
    }
  } catch (_) { /* meta nai */ }
  return null;
}

function reload(reason) {
  if (!loading) {
    loading = (async () => {
      const v = await readVersion();
      const [ps, cs] = await Promise.all([db.collection(P()).get(), db.collection(C()).get()]);
      cache.products = ps.docs.map((d) => ({ id: d.id, ...d.data() }));
      cache.collections = cs.docs.map((d) => ({ id: d.id, name: d.data().name || d.id }));
      cache.version = v;
      cache.loadedAt = cache.checkedAt = Date.now();
      cache.loads++;
      cache.lastCheck = 'নতুন করে লোড: ' + reason;
    })().finally(() => { loading = null; });
  }
  return loading;
}

// sessionActive=true  -> kono check na, cache-i
// sessionActive=false -> meta check; bodle thakle update, na hole agerr cache
async function ensureFresh({ sessionActive = false } = {}) {
  if (!cache.loadedAt) return reload('প্রথমবার');
  if (sessionActive) { cache.lastCheck = 'session চালু → cache'; return; }
  if (Date.now() - cache.checkedAt < gap()) return;
  try {
    const v = await readVersion();
    cache.checkedAt = Date.now();
    if (v === null) {
      if (Date.now() - cache.loadedAt > FALLBACK_TTL) return await reload('meta নেই, সময় পেরিয়েছে');
      cache.lastCheck = 'meta নেই → cache';
      return;
    }
    if (v !== cache.version) return await reload('meta বদলেছে');
    cache.lastCheck = 'meta একই → আগের cache';
  } catch (e) {
    cache.lastCheck = 'check ব্যর্থ, আগের cache: ' + e.message;
  }
}

const peekProducts = () => cache.products;
const peekCollections = () => cache.collections;
const refreshNow = () => reload('হাতে রিফ্রেশ');
const cacheInfo = () => ({
  products: cache.products.length, collections: cache.collections.length, version: cache.version,
  loadedAt: cache.loadedAt, checkedAt: cache.checkedAt, loads: cache.loads, lastCheck: cache.lastCheck,
});
async function getProductsFresh() { await ensureFresh({ sessionActive: false }); return cache.products; }

module.exports = { ensureFresh, peekProducts, peekCollections, refreshNow, cacheInfo, getProductsFresh };
