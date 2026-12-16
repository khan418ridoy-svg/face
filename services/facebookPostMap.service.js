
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

// pageId:postId -> { data, expiresAt }
const cache = new Map();

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function normalizePostId(value) {
  const id = String(value || '').trim();

  if (!id || id.length > 200 || id.includes('/')) {
    return '';
  }

  return id;
}

function normalizePageId(value) {
  const id = String(value || '').trim();

  if (!id || id.length > 200 || id.includes('/')) {
    return '';
  }

  return id;
}

function makeDocumentId(pageId, postId) {
  const page = normalizePageId(pageId);
  const post = normalizePostId(postId);

  if (!page || !post) return '';

  return `teo-${page}_${post}`;
}

function makeCacheKey(postId, pageId = '') {
  return pageId
    ? `${pageId}:${postId}`
    : String(postId);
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

function setCache(postId, pageId, data) {
  cache.set(makeCacheKey(postId, pageId), {
    data,
    expiresAt: Date.now() + CACHE_TTL,
  });

  return data;
}

function getCache(postId, pageId = '') {
  const item = cache.get(makeCacheKey(postId, pageId));

  if (!item) return undefined;

  if (Date.now() >= item.expiresAt) {
    cache.delete(makeCacheKey(postId, pageId));
    return undefined;
  }

  return item.data;
}

// --------------------------------------------------
// GET MAPPING
// --------------------------------------------------

async function getMapping(postId, pageId = '') {
  const id = normalizePostId(postId);
  const page = normalizePageId(pageId);

  if (!id) return null;

  const cached = getCache(id, page);

  if (cached !== undefined) {
    return cached;
  }

  let snap = null;

  // নতুন Format:
  // facebookProductPosts/teo-{pageId}_{postId}
  if (page) {
    const newDocumentId = makeDocumentId(page, id);

    snap = await db
      .collection(COLLECTION)
      .doc(newDocumentId)
      .get();
  }

  // পুরোনো Format:
  // facebookProductPosts/{postId}
  if (!snap || !snap.exists) {
    snap = await db
      .collection(COLLECTION)
      .doc(id)
      .get();
  }

  if (!snap.exists) {
    setCache(id, page, null);
    return null;
  }

  const mapping = normalizeMapping(id, snap.data());

  if (
    !mapping.active ||
    !mapping.pageId ||
    !mapping.productId
  ) {
    setCache(id, page, null);
    return null;
  }

  if (page && mapping.pageId !== page) {
    setCache(id, page, null);
    return null;
  }

  setCache(id, page, mapping);

  // Page ID না দিয়ে lookup হলে page-specific cache-ও তৈরি।
  if (!page) {
    setCache(id, mapping.pageId, mapping);
  }

  return mapping;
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

  const documentId = makeDocumentId(page, id);

  const ref = db
    .collection(COLLECTION)
    .doc(documentId);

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
    page,
    mapping.active ? mapping : null
  );

  // Legacy lookup cache-এ নতুন mapping রাখছি না।
  cache.delete(makeCacheKey(id));

  return {
    ...mapping,
    documentId,
  };
}

// --------------------------------------------------
// DISABLE MAPPING
// --------------------------------------------------

async function disableMapping(postId, pageId = '') {
  const id = normalizePostId(postId);
  const page = normalizePageId(pageId);

  if (!id) {
    throw new Error('Valid Facebook Post ID প্রয়োজন।');
  }

  let ref;

  if (page) {
    ref = db
      .collection(COLLECTION)
      .doc(makeDocumentId(page, id));
  } else {
    ref = db
      .collection(COLLECTION)
      .doc(id);
  }

  const snap = await ref.get();

  if (!snap.exists && !page) {
    throw new Error(
      'Mapping পাওয়া যায়নি। নতুন Mapping বন্ধ করতে Page ID-ও পাঠান।'
    );
  }

  await ref.set(
    {
      active: false,
      updatedAt: Date.now(),
    },
    { merge: true }
  );

  if (page) {
    setCache(id, page, null);
  } else {
    cache.delete(makeCacheKey(id));
  }

  return {
    success: true,
    postId: id,
    pageId: page,
    active: false,
  };
}

// --------------------------------------------------
// DELETE MAPPING
// --------------------------------------------------

async function deleteMapping(postId, pageId = '') {
  const id = normalizePostId(postId);
  const page = normalizePageId(pageId);

  if (!id) {
    throw new Error('Valid Facebook Post ID প্রয়োজন।');
  }

  const ref = page
    ? db.collection(COLLECTION).doc(makeDocumentId(page, id))
    : db.collection(COLLECTION).doc(id);

  await ref.delete();

  if (page) {
    cache.delete(makeCacheKey(id, page));
  } else {
    cache.delete(makeCacheKey(id));
  }

  return {
    success: true,
    postId: id,
    pageId: page,
  };
}

// --------------------------------------------------
// CACHE MANAGEMENT
// --------------------------------------------------

function clearCache(postId, pageId = '') {
  if (postId && pageId) {
    cache.delete(makeCacheKey(
      normalizePostId(postId),
      normalizePageId(pageId)
    ));

    return;
  }

  if (postId) {
    cache.delete(makeCacheKey(normalizePostId(postId)));
    return;
  }

  cache.clear();
}

function cacheInfo() {
  let activeEntries = 0;

  for (const [key, item] of cache.entries()) {
    if (Date.now() >= item.expiresAt) {
      cache.delete(key);
    } else {
      activeEntries++;
    }
  }

  return {
    collection: COLLECTION,
    documentIdFormat: 'teo-{pageId}_{postId}',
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
