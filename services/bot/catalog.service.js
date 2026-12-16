
'use strict';

const CAP = 120;

// --------------------------------------------------
// NORMALIZE FIRESTORE PRODUCT SCHEMA
// --------------------------------------------------

function normalizeVariant(v = {}) {
  return {
    ...v,

    // New schema + legacy schema
    variantSku: String(v.variantSku || v.sku || ''),
    stock: Math.max(
      0,
      Number(v.stockQuantity ?? v.stock ?? 0) || 0
    ),

    color: String(
      v.attributes?.color ??
      v.color ??
      v.name ??
      ''
    ),

    size: String(
      v.attributes?.size ??
      v.size ??
      ''
    ),

    sellingPrice: Math.max(
      0,
      Number(v.sellingPrice ?? v.price ?? 0) || 0
    ),

    active: v.active !== false,
  };
}

function normalizeProduct(p = {}) {
  return {
    ...p,

    id: String(p.id || ''),

    name: String(p.name || p.title || ''),

    sku: String(p.sku || ''),

    variants: Array.isArray(p.variants)
      ? p.variants.map(normalizeVariant)
      : [],
  };
}

function isProductActive(p) {
  if (p.active === false) return false;
  if (p.deleted === true) return false;

  const status = String(p.status || '').toLowerCase();

  if (
    status &&
    !['active', 'published', 'publish'].includes(status)
  ) {
    return false;
  }

  return true;
}

// --------------------------------------------------
// COLLECTION MATCHING
// --------------------------------------------------

function inCollection(p, id) {
  const target = String(id);

  const assigned = Array.isArray(p.assignments)
    ? p.assignments
    : [];

  const assignmentMatch = assigned.some((a) =>
    String(a?.collectionId || '') === target
  );

  if (assignmentMatch) return true;

  const values = [
    p.collectionIds,
    p.collections,
    p.collectionId,
    p.collection,
  ];

  return values.some((v) =>
    Array.isArray(v)
      ? v.some((x) => String(x?.id ?? x) === target)
      : v != null && String(v?.id ?? v) === target
  );
}

// --------------------------------------------------
// PRICE & STOCK
// --------------------------------------------------

function priceOf(product, variant = {}) {
  const value =
    variant.sellingPrice ??
    variant.price ??
    product.sellingPrice ??
    product.price ??
    0;

  return Math.max(0, Number(value) || 0);
}

function activeVariants(product) {
  return (product.variants || []).filter(
    (v) => v.active !== false
  );
}

function inStock(product) {
  return activeVariants(product).filter(
    (v) => Number(v.stock || 0) > 0
  );
}

function lowestPrice(product) {
  const variants = inStock(product);

  if (variants.length) {
    return Math.min(
      ...variants.map((v) => priceOf(product, v))
    );
  }

  return 0;
}

// --------------------------------------------------
// COLLECTION SCOPE
// --------------------------------------------------

function scope(products, cfg = {}, session = {}, allowed = []) {
  const normalized = (Array.isArray(products) ? products : [])
    .map(normalizeProduct)
    .filter(isProductActive);

  // One selected collection
  if (allowed.length === 1) {
    return normalized.filter((p) =>
      inCollection(p, allowed[0].id)
    );
  }

  // Customer selected a collection in current session
  if (
    session.collectionId &&
    session.collectionId !== '*'
  ) {
    return normalized.filter((p) =>
      inCollection(p, session.collectionId)
    );
  }

  // Page configured for selected collections
  if (cfg.mode === 'selected') {
    return normalized.filter((p) =>
      allowed.some((c) => inCollection(p, c.id))
    );
  }

  // Default: all collections
  return normalized;
}

// --------------------------------------------------
// SEARCH TEXT
// --------------------------------------------------

function textOf(p) {
  const assignmentText = (p.assignments || [])
    .flatMap((a) => [
      a.collectionId,
      a.categoryId,
      a.subCategoryId,
      a.subcategoryId,
    ]);

  return [
    p.name,
    p.title,
    p.sku,
    p.category,
    p.categoryId,
    p.subcategory,
    p.subcategoryId,
    ...assignmentText,
    ...(Array.isArray(p.tags) ? p.tags : []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

// --------------------------------------------------
// PRODUCT SCORE
// --------------------------------------------------

function discountPct(p) {
  const variant = inStock(p)[0] || {};

  const regular = Number(
    variant.regularPrice ??
    variant.realPrice ??
    p.regularPrice ??
    p.realPrice ??
    0
  );

  const selling = priceOf(p, variant);

  return regular > selling && selling > 0
    ? ((regular - selling) / regular) * 100
    : 0;
}

function score(p) {
  return (
    Number(p.sold ?? p.salesCount ?? p.orders ?? 0) * 10 +
    (p.featured ? 50 : 0) +
    discountPct(p)
  );
}

// --------------------------------------------------
// PRODUCT SEARCH
// --------------------------------------------------

function search(products, q = {}, limit = 6) {
  const keywords = (
    Array.isArray(q.keywords) ? q.keywords : []
  )
    .map((k) => String(k).toLowerCase().trim())
    .filter(Boolean);

  let list = (Array.isArray(products) ? products : [])
    .map(normalizeProduct)
    .filter(isProductActive)
    .filter((p) => inStock(p).length > 0);

  if (keywords.length) {
    list = list.filter((p) => {
      const searchable = textOf(p);

      return keywords.some((keyword) =>
        searchable.includes(keyword)
      );
    });
  }

  if (q.maxPrice != null) {
    const max = Number(q.maxPrice);

    if (Number.isFinite(max)) {
      list = list.filter((p) =>
        lowestPrice(p) <= max
      );
    }
  }

  if (q.minPrice != null) {
    const min = Number(q.minPrice);

    if (Number.isFinite(min)) {
      list = list.filter((p) =>
        lowestPrice(p) >= min
      );
    }
  }

  const sort =
    q.sort === 'price_low'
      ? (a, b) => lowestPrice(a) - lowestPrice(b)
      : q.sort === 'price_high'
        ? (a, b) => lowestPrice(b) - lowestPrice(a)
        : (a, b) =>
            score(b) - score(a) ||
            lowestPrice(b) - lowestPrice(a);

  const maxResults = Math.min(
    Math.max(Number(limit) || 6, 1),
    20
  );

  return list.sort(sort).slice(0, maxResults);
}

// --------------------------------------------------
// PRODUCT IMAGE
// --------------------------------------------------

function imageOf(p) {
  const firstImage = Array.isArray(p.images)
    ? p.images[0]
    : null;

  const image =
    p.image ||
    p.imageUrl ||
    p.thumbnail ||
    firstImage?.url ||
    firstImage?.secure_url ||
    firstImage ||
    p.variants?.[0]?.image;

  if (typeof image === 'string' && image.startsWith('https://')) {
    return image;
  }

  return '';
}

// --------------------------------------------------
// FACEBOOK PRODUCT CARD
// --------------------------------------------------

function toCard(input) {
  const p = normalizeProduct(input);
  const variants = inStock(p);

  const sizes = [
    ...new Set(
      variants
        .map((v) => v.size)
        .filter(Boolean)
    ),
  ].join(', ');

  const price = lowestPrice(p);

  return {
    sku: p.sku,

    title: String(
      p.name || p.title || p.sku || 'প্রোডাক্ট'
    ).slice(0, 80),

    subtitle: [
      p.sku ? `কোড: ${p.sku}` : '',
      price ? `${price}৳ থেকে` : '',
      sizes ? `সাইজ: ${sizes}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 80),

    image: imageOf(p),
  };
}

// --------------------------------------------------
// SAFE GEMINI CATALOG
// Cost price / private data is never included.
// --------------------------------------------------

function compact(products) {
  return (Array.isArray(products) ? products : [])
    .map(normalizeProduct)
    .filter(isProductActive)
    .slice(0, CAP)
    .map((p) => ({
      sku: p.sku,

      name: p.name,

      cat: p.category || p.categoryId || '',

      variants: activeVariants(p).map((v) => ({
        vs: v.variantSku,

        c: v.color,

        s: v.size,

        price: priceOf(p, v),

        stock: Math.min(
          Math.max(Number(v.stock) || 0, 0),
          20
        ),
      })),
    }));
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  normalizeVariant,
  normalizeProduct,
  isProductActive,

  inCollection,
  priceOf,
  activeVariants,
  inStock,
  lowestPrice,

  scope,
  search,
  toCard,
  compact,
};
