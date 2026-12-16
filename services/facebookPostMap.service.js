
'use strict';

const db = require('../config/firebase');

// --------------------------------------------------
// CONFIG
// --------------------------------------------------

const COLLECTION = 'facebookProductPosts';

const CACHE_TTL = Math.max(
  60 * 1000,
  Number(
    process.env.FACEBOOK_POST_MAP_CACHE_TTL_MS ||
    10 * 60 * 1000
  )
);

// postId -> { data, expiresAt }
const cache = new Map();

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function normalizePostId(value) {
  const id = String(value || '').trim();

  if (
    !id ||
    id.length > 200 ||
    id.includes('/')
  ) {
    return '';
  }

  return id;
}

function normalizePageId(value) {
  return String(value || '').trim();
}

function normalizeMapping(postId, data = {}) {
  return {
    postId,
    pageId: normalizePageId(data.pageId),
    productId: String(data.productId || '').trim(),
    sku: String(data.sku || '').trim(),
    active: data.active === true,
  };
}

function setCache(postId, data) {
  cache.set(postId, {
    data,
    expiresAt: Date.now() + CACHE_TTL,
  });

  return data;
}

function getCache(postId) {
  const item = cache.get(postId);

  if (!item) return undefined;

  if (Date.now() >= item.expiresAt) {
    cache.delete(postId);
    return undefined;
  }

  return item.data;
}

// --------------------------------------------------
// GET MAPPING
// --------------------------------------------------

async function getMapping(postId, pageId = '') {
  const id = normalizePostId(postId);

  if (!id) return null;

  const requestedPageId = normalizePageId(pageId);

  // Cache hit: Firestore Read হবে না।
  const cached = getCache(id);

  if (cached !== undefined) {
    if (!cached) return null;

    if (
      requestedPageId &&
      cached.pageId !== requestedPageId
    ) {
      return null;
    }

    return cached;
  }

  // Cache miss: সরাসরি Document Read।
  const ref = db
    .collection(COLLECTION)
    .doc(id);

  const snap = await ref.get();

  if (!snap.exists) {
    setCache(id, null);
    return null;
  }

  const mapping = normalizeMapping(
    id,
    snap.data()
  );

  if (
    !mapping.active ||
    !mapping.pageId ||
    !mapping.productId
  ) {
    setCache(id, null);
    return null;
  }

  if (
    requestedPageId &&
    mapping.pageId !== requestedPageId
  ) {
    setCache(id, null);
    return null;
  }

  return setCache(id, mapping);
}

// --------------------------------------------------
// SAVE / UPDATE MAPPING
// --------------------------------------------------

async function saveMapping({
  postId,
  pageId,
  productId,
  sku,
  active = true,
}) {
  const id = normalizePostId(postId);
  const page = normalizePageId(pageId);
  const product = String(productId || '').trim();

  if (!id) {
    throw new Error('Valid Facebook Post ID প্রয়োজন।');
  }

  if (!page) {
    throw new Error('Facebook Page ID প্রয়োজন।');
  }

  if (!product) {
    throw new Error('Product ID প্রয়োজন।');
  }

  const ref = db
    .collection(COLLECTION)
    .doc(id);

  // Admin-এর Save/Update action-এ একবার Read।
  // Comment আসার সময় এই Read হবে না।
  const existing = await ref.get();

  const now = Date.now();

  const data = {
    pageId: page,
    productId: product,
    sku: String(sku || '').trim(),
    active: active === true,
    updatedAt: now,
  };

  if (!existing.exists) {
    data.createdAt = now;
  }

  await ref.set(data, { merge: true });

  const mapping = normalizeMapping(id, data);

  setCache(
    id,
    mapping.active ? mapping : null
  );

  return mapping;
}

// --------------------------------------------------
// DISABLE MAPPING
// --------------------------------------------------

async function disableMapping(postId) {
  const id = normalizePostId(postId);

  if (!id) {
    throw new Error('Valid Facebook Post ID প্রয়োজন।');
  }

  await db
    .collection(COLLECTION)
    .doc(id)
    .set(
      {
        active: false,
        updatedAt: Date.now(),
      },
      { merge: true }
    );

  setCache(id, null);

  return {
    success: true,
    postId: id,
    active: false,
  };
}

// --------------------------------------------------
// DELETE MAPPING
// --------------------------------------------------

async function deleteMapping(postId) {
  const id = normalizePostId(postId);

  if (!id) {
    throw new Error('Valid Facebook Post ID প্রয়োজন।');
  }

  await db
    .collection(COLLECTION)
    .doc(id)
    .delete();

  cache.delete(id);

  return {
    success: true,
    postId: id,
  };
}

// --------------------------------------------------
// CACHE MANAGEMENT
// --------------------------------------------------

function clearCache(postId) {
  if (postId) {
    cache.delete(normalizePostId(postId));
    return;
  }

  cache.clear();
}

function cacheInfo() {
  let activeEntries = 0;

  for (const [id, item] of cache.entries()) {
    if (Date.now() >= item.expiresAt) {
      cache.delete(id);
    } else {
      activeEntries++;
    }
  }

  return {
    collection: COLLECTION,
    ttlMs: CACHE_TTL,
    cachedPosts: activeEntries,
  };
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  getMapping,
  saveMapping,
  disableMapping,
  deleteMapping,
  clearCache,
  cacheInfo,
};
