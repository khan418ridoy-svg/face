
'use strict';

const CAP = 120;

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

const str = (value) =>
  String(value ?? '').trim();

const positiveNumber = (...values) => {
  for (const value of values) {
    if (
      value !== null &&
      value !== undefined &&
      value !== '' &&
      Number.isFinite(Number(value)) &&
      Number(value) > 0
    ) {
      return Number(value);
    }
  }

  return 0;
};

function unique(values) {
  return [...new Set(values.map(str).filter(Boolean))];
}

// --------------------------------------------------
// NORMALIZE VARIANT
// --------------------------------------------------

function normalizeVariant(v = {}, product = {}) {
  const attributes = v.attributes || {};

  return {
    ...v,

    variantSku: str(
      v.variantSku || v.sku || ''
    ),

    barcode: str(v.barcode || ''),

    stock: Math.max(
      0,
      Number(v.stockQuantity ?? v.stock ?? 0) || 0
    ),

    color: str(
      attributes.color ??
      v.color ??
      v.name ??
      ''
    ),

    size: str(
      attributes.size ??
      v.size ??
      ''
    ),

    // Null variant price হলে Product-এর দাম ব্যবহার হবে।
    sellingPrice: positiveNumber(
      v.sellingPrice,
      v.discountPrice,
      v.price,
      product.sellingPrice,
      product.discountPrice,
      product.price
    ),

    regularPrice: positiveNumber(
      v.regularPrice,
      v.realPrice,
      product.regularPrice,
      product.price
    ),

    active: v.active !== false,
  };
}

// --------------------------------------------------
// NORMALIZE PRODUCT
// --------------------------------------------------

function normalizeProduct(p = {}) {
  const catalog = Array.isArray(p.catalog)
    ? p.catalog
    : [];

  const catalogCategories = catalog.flatMap((entry) =>
    Array.isArray(entry?.categories)
      ? entry.categories
      : []
  );

  const collectionIds = unique([
    ...(Array.isArray(p.collectionIds)
      ? p.collectionIds
      : []),

    ...catalogCategories.map(
      (item) => item.collectionId
    ),

    ...catalog.map(
      (item) => item.collectionId
    ),
  ]);

  const categoryIds = unique([
    ...(Array.isArray(p.categoryIds)
      ? p.categoryIds
      : []),

    ...catalogCategories.map(
      (item) => item.categoryId
    ),
  ]);

  const subcategoryIds = unique([
    ...(Array.isArray(p.subcategoryIds)
      ? p.subcategoryIds
      : []),

    ...catalogCategories.flatMap((item) =>
      Array.isArray(item.subcategoryIds)
        ? item.subcategoryIds
        : []
    ),
  ]);

  const categoryKeys = unique([
    ...(Array.isArray(p.categoryKeys)
      ? p.categoryKeys
      : []),

    ...catalogCategories.flatMap((item) =>
      Array.isArray(item.categoryKeys)
        ? item.categoryKeys
        : []
    ),
  ]);

  const subcategoryKeys = unique([
    ...(Array.isArray(p.subcategoryKeys)
      ? p.subcategoryKeys
      : []),

    ...catalogCategories.flatMap((item) =>
      Array.isArray(item.subcategoryKeys)
        ? item.subcategoryKeys
        : []
    ),
  ]);

  const product = {
    ...p,

    id: str(p.id || ''),

    name: str(p.name || p.title || ''),

    sku: str(p.sku || ''),

    barcode: str(p.barcode || ''),

    collectionIds,
    categoryIds,
    subcategoryIds,
    categoryKeys,
    subcategoryKeys,

    variants: [],
  };

  product.variants = Array.isArray(p.variants)
    ? p.variants.map((v) =>
        normalizeVariant(v, product)
      )
    : [];

  return product;
}

// --------------------------------------------------
// PRODUCT STATUS
// --------------------------------------------------

function isProductActive(p) {
  if (p.active === false) return false;
  if (p.deleted === true) return false;

  const status = str(p.status).toLowerCase();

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

function inCollection(input, id) {
  const p = normalizeProduct(input);
  const target = str(id);

  if (!target) return false;

  if (p.collectionIds.includes(target)) {
    return true;
  }

  const assignments = Array.isArray(p.assignments)
    ? p.assignments
    : [];

  const assignmentMatch = assignments.some((item) =>
    str(item?.collectionId) === target
  );

  if (assignmentMatch) return true;

  const legacyValues = [
    p.collections,
    p.collectionId,
    p.collection,
  ];

  return legacyValues.some((value) =>
    Array.isArray(value)
      ? value.some((item) =>
          str(item?.id ?? item) === target
        )
      : value != null &&
        str(value?.id ?? value) === target
  );
}

// --------------------------------------------------
// PRICE & STOCK
// --------------------------------------------------

function priceOf(input, variant = {}) {
  const p = normalizeProduct(input);

  const v = variant && Object.keys(variant).length
    ? variant
    : {};

  return positiveNumber(
    v.sellingPrice,
    v.discountPrice,
    v.price,
    p.sellingPrice,
    p.discountPrice,
    p.price
  );
}

function regularPriceOf(input, variant = {}) {
  const p = normalizeProduct(input);

  return positiveNumber(
    variant.regularPrice,
    variant.realPrice,
    p.regularPrice,
    p.realPrice,
    p.price,
    priceOf(p, variant)
  );
}

function activeVariants(input) {
  const p = normalizeProduct(input);

  return p.variants.filter(
    (v) => v.active !== false
  );
}

function inStock(input) {
  return activeVariants(input).filter(
    (v) => Number(v.stock || 0) > 0
  );
}

function totalStock(input) {
  return inStock(input).reduce(
    (sum, variant) =>
      sum + Number(variant.stock || 0),
    0
  );
}

function lowestPrice(input) {
  const p = normalizeProduct(input);
  const variants = inStock(p);

  if (variants.length) {
    return Math.min(
      ...variants.map((v) => priceOf(p, v))
    );
  }

  return priceOf(p);
}

// --------------------------------------------------
// COLLECTION SCOPE
// --------------------------------------------------

function scope(
  products,
  cfg = {},
  session = {},
  allowed = []
) {
  const normalized = (
    Array.isArray(products) ? products : []
  )
    .map(normalizeProduct)
    .filter(isProductActive);

  if (
    session.collectionId &&
    session.collectionId !== '*'
  ) {
    return normalized.filter((p) =>
      inCollection(p, session.collectionId)
    );
  }

  if (cfg.mode === 'selected') {
    const selectedIds = (cfg.collectionIds || [])
      .map(str)
      .filter(Boolean);

    return normalized.filter((p) =>
      selectedIds.some((id) =>
        inCollection(p, id)
      )
    );
  }

  if (allowed.length === 1) {
    return normalized.filter((p) =>
      inCollection(p, allowed[0].id)
    );
  }

  return normalized;
}

// --------------------------------------------------
// SEARCH TEXT
// --------------------------------------------------

function textOf(input) {
  const p = normalizeProduct(input);

  const assignmentText = (
    Array.isArray(p.assignments)
      ? p.assignments
      : []
  ).flatMap((item) => [
    item.collectionId,
    item.categoryId,
    item.subCategoryId,
    item.subcategoryId,
  ]);

  const variantText = p.variants.flatMap((v) => [
    v.variantSku,
    v.barcode,
    v.color,
    v.size,
  ]);

  return [
    p.name,
    p.title,
    p.sku,
    p.barcode,
    p.description,
    p.category,
    p.categoryId,
    p.subcategory,
    p.subcategoryId,

    ...p.collectionIds,
    ...p.categoryIds,
    ...p.subcategoryIds,
    ...p.categoryKeys,
    ...p.subcategoryKeys,

    ...assignmentText,
    ...variantText,

    ...(Array.isArray(p.tags) ? p.tags : []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

// --------------------------------------------------
// PRODUCT SCORE
// --------------------------------------------------

function discountPct(input) {
  const p = normalizeProduct(input);
  const variant = inStock(p)[0] || {};

  const regular = regularPriceOf(p, variant);
  const selling = priceOf(p, variant);

  return regular > selling && selling > 0
    ? ((regular - selling) / regular) * 100
    : 0;
}

function score(input) {
  const p = normalizeProduct(input);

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
    .map((keyword) =>
      str(keyword).toLowerCase()
    )
    .filter(Boolean);

  let list = (
    Array.isArray(products) ? products : []
  )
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
      ? (a, b) =>
          lowestPrice(a) - lowestPrice(b)
      : q.sort === 'price_high'
        ? (a, b) =>
            lowestPrice(b) - lowestPrice(a)
        : (a, b) =>
            score(b) - score(a) ||
            lowestPrice(a) - lowestPrice(b);

  const maxResults = Math.min(
    Math.max(Number(limit) || 6, 1),
    20
  );

  return list.sort(sort).slice(0, maxResults);
}

// --------------------------------------------------
// PRODUCT IMAGE
// --------------------------------------------------

function imageOf(input) {
  const p = normalizeProduct(input);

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

  if (
    typeof image === 'string' &&
    image.startsWith('https://')
  ) {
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

  const sizes = unique(
    variants.map((v) => v.size)
  ).join(', ');

  const colors = unique(
    variants.map((v) => v.color)
  ).join(', ');

  const price = lowestPrice(p);
  const regular = regularPriceOf(
    p,
    variants[0] || {}
  );

  const hasDiscount =
    regular > price && price > 0;

  return {
    sku: p.sku,

    title: str(
      p.name || p.title || p.sku || 'প্রোডাক্ট'
    ).slice(0, 80),

    subtitle: [
      p.sku ? `কোড: ${p.sku}` : '',
      price ? `${price}৳` : '',
      hasDiscount ? `আগে ${regular}৳` : '',
      sizes ? `সাইজ: ${sizes}` : '',
      colors ? `কালার: ${colors}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 80),

    image: imageOf(p),
  };
}

// --------------------------------------------------
// SAFE GEMINI CATALOG
// Private cost data is never included.
// --------------------------------------------------

function compact(products) {
  return (
    Array.isArray(products) ? products : []
  )
    .map(normalizeProduct)
    .filter(isProductActive)
    .slice(0, CAP)
    .map((p) => ({
      sku: p.sku,
      barcode: p.barcode,
      name: p.name,

      cat: [
        ...p.collectionIds,
        ...p.categoryIds,
        ...p.subcategoryIds,
      ].join(', '),

      description: str(p.description).slice(0, 250),

      variants: activeVariants(p).map((v) => ({
        vs: v.variantSku,
        barcode: v.barcode,
        c: v.color,
        s: v.size,
        price: priceOf(p, v),
        regularPrice: regularPriceOf(p, v),
        stock: Number(v.stock || 0),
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
  regularPriceOf,
  activeVariants,
  inStock,
  totalStock,
  lowestPrice,
  imageOf,

  scope,
  search,
  toCard,
  compact,
};
