const router = require('express').Router();
const admin = require('firebase-admin');
require('../config/firebase'); // admin SDK init
const { handleIncoming } = require('../services/bot/botEngine.service');
const { getPageConfig, listPages, savePage, deletePage } = require('../services/bot/pages.service');
const { resetSession } = require('../services/bot/session.service');
const { ensureFresh, peekCollections, refreshNow, cacheInfo } = require('../services/products.service');
const meta = require('../services/meta.service');
const trace = require('../services/bot/trace.service');

// Firebase admin user login: Authorization: Bearer <Firebase ID token>
router.use(async (req, res, next) => {
  const h = req.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'আগে লগইন করুন' });
  const allow = (process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allow.length) return res.status(503).json({ error: '.env-e ADMIN_EMAILS set korun' });
  try {
    const d = await admin.auth().verifyIdToken(token);
    if (!d.email || !allow.includes(d.email.toLowerCase())) return res.status(403).json({ error: 'এই ইমেইলের অ্যাক্সেস নেই' });
    req.user = d;
    next();
  } catch (_) {
    res.status(401).json({ error: 'লগইন মেয়াদ শেষ, আবার লগইন করুন' });
  }
});

const wrap = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (e) { res.status(400).json({ error: e.message }); } };

router.get('/logs', (_req, res) => res.json(trace.logs));
router.get('/cache', (_req, res) => res.json(cacheInfo()));
router.post('/cache/refresh', wrap(async () => { await refreshNow(); return cacheInfo(); }));
router.get('/collections', wrap(async () => { await ensureFresh({ sessionActive: false }); return peekCollections(); }));

// Meta login-er short token -> long token -> sob Page-er token save
router.post('/meta/connect', wrap((req) => meta.connect(req.body?.accessToken)));

router.get('/pages', wrap(() => listPages()));

router.post('/pages/:id/settings', wrap(async (req) => {
  const { active, mode, collectionIds } = req.body || {};
  await savePage(req.params.id, {
    active: active !== false,
    mode: mode === 'selected' ? 'selected' : 'all',
    collectionIds: Array.isArray(collectionIds) ? collectionIds.map(String) : [],
  });
  return { ok: true };
}));

router.post('/pages/:id/subscribe', wrap(async (req) => {
  const cfg = await getPageConfig(req.params.id);
  if (!cfg?.accessToken) throw new Error('এই Page-এর token নেই, আবার Meta login দিন');
  await meta.subscribe(req.params.id, cfg.accessToken);
  await savePage(req.params.id, { subscribed: true, subscribeError: '' });
  return { ok: true };
}));

router.delete('/pages/:id', wrap(async (req) => { await deletePage(req.params.id); return { ok: true }; }));

// sample message diye test: Facebook-e kichu jay na, order-o save hoy na
router.post('/test', wrap(async (req) => {
  const { text = '', payload = '', pageId = '', reset = false } = req.body || {};
  const key = 'test-' + (pageId || 'default');
  if (reset) { await resetSession(key, 'tester'); return { reply: 'Reset হয়েছে', quickReplies: [], cards: [] }; }
  const real = pageId ? await getPageConfig(pageId) : null;
  const cfg = { pageId: key, mode: real?.mode || 'all', collectionIds: real?.collectionIds || [], accessToken: '', active: true };
  const out = await handleIncoming({ pageId: key, psid: 'tester', text, payload, dry: true, cfg });
  return out || { reply: '', quickReplies: [], cards: [] };
}));

module.exports = router;
