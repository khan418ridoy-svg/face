const db = require('../../config/firebase');
const { encrypt, decrypt } = require('../crypto.service');

const TTL = 2 * 60 * 1000;
const cache = new Map();
const col = () => db.collection('botPages');

// botPages/{pageId}: name, picture, accessToken(encrypted), mode:'all'|'selected', collectionIds[], active, tokenInvalid, subscribed
function normalize(id, d) {
  const cfg = { pageId: id, ...d, accessToken: decrypt(d.accessToken) };
  if (cfg.mode === 'collection') { // purano format
    cfg.mode = 'selected';
    cfg.collectionIds = [cfg.collectionId].filter(Boolean);
  }
  if (cfg.mode !== 'selected') cfg.mode = 'all';
  cfg.collectionIds = (cfg.collectionIds || []).map(String);
  return cfg;
}

async function getPageConfig(pageId) {
  const id = String(pageId);
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL) return hit.cfg;

  const snap = await col().doc(id).get();
  let cfg = null;
  if (snap.exists) cfg = normalize(id, snap.data());
  else if (process.env.FB_PAGE_ACCESS_TOKEN && (!process.env.FB_PAGE_ID || process.env.FB_PAGE_ID === id)) {
    cfg = { pageId: id, name: 'Default page', accessToken: process.env.FB_PAGE_ACCESS_TOKEN, mode: 'all', collectionIds: [], active: true };
  }
  cache.set(id, { cfg, at: Date.now() });
  return cfg;
}

async function listPages() {
  const snap = await col().get();
  return snap.docs.map((d) => {
    const { accessToken, collectionId, ...rest } = d.data();
    const mode = rest.mode === 'selected' || rest.mode === 'collection' ? 'selected' : 'all';
    const collectionIds = (rest.collectionIds || (collectionId ? [collectionId] : [])).map(String);
    return { ...rest, pageId: d.id, mode, collectionIds, hasToken: !!accessToken };
  });
}

// Meta login-er por page save/update. Notun page hole default setting, purano hole setting thake
async function upsertConnected(pageId, { name, accessToken, picture }) {
  const id = String(pageId);
  const snap = await col().doc(id).get();
  const base = { name: name || id, picture: picture || '', accessToken: encrypt(accessToken), tokenInvalid: false, tokenSavedAt: Date.now() };
  await col().doc(id).set(snap.exists ? base : { ...base, mode: 'all', collectionIds: [], active: true }, { merge: true });
  cache.delete(id);
}

async function savePage(pageId, data) {
  const d = { ...data };
  if (d.accessToken) d.accessToken = encrypt(d.accessToken);
  await col().doc(String(pageId)).set(d, { merge: true });
  cache.delete(String(pageId));
}

const markTokenInvalid = (pageId) => savePage(pageId, { tokenInvalid: true });
async function deletePage(pageId) { await col().doc(String(pageId)).delete(); cache.delete(String(pageId)); }

module.exports = { getPageConfig, listPages, upsertConnected, savePage, markTokenInvalid, deletePage };
