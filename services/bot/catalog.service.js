const CAP = 120; // Gemini-ke max koyta product dekhabo

// product-er collection field-er nam alada hole ekhane milan
function inCollection(p, id) {
  return [p.collectionIds, p.collections, p.collectionId, p.collection].some((v) =>
    Array.isArray(v)
      ? v.map((x) => String(x?.id ?? x)).includes(String(id))
      : v != null && String(v?.id ?? v) === String(id)
  );
}

const priceOf = (p, v) => v.sellingPrice ?? p.sellingPrice ?? 0;
const inStock = (p) => (p.variants || []).filter((v) => (v.stock ?? 0) > 0);
const lowestPrice = (p) => {
  const vs = inStock(p);
  return vs.length ? Math.min(...vs.map((v) => priceOf(p, v))) : 0;
};

// bot ei page-e kon product dekhabe
function scope(products, cfg, session, allowed) {
  if (allowed.length === 1) return products.filter((p) => inCollection(p, allowed[0].id));
  if (session.collectionId && session.collectionId !== '*') return products.filter((p) => inCollection(p, session.collectionId));
  if (cfg.mode === 'selected') return products.filter((p) => allowed.some((c) => inCollection(p, c.id)));
  return products;
}

const textOf = (p) =>
  [p.name, p.title, p.sku, p.category, p.subcategory, ...(Array.isArray(p.tags) ? p.tags : [])]
    .filter(Boolean).join(' ').toLowerCase();

// "best" = sold/salesCount beshi, featured, discount beshi. Field na thakle dam-er upor
function discountPct(p) {
  const v = inStock(p)[0] || {};
  const real = Number(v.regularPrice ?? v.realPrice ?? p.regularPrice ?? p.realPrice ?? 0);
  const sell = priceOf(p, v);
  return real > sell && sell > 0 ? ((real - sell) / real) * 100 : 0;
}
const score = (p) => Number(p.sold ?? p.salesCount ?? p.orders ?? 0) * 10 + (p.featured ? 50 : 0) + discountPct(p);

function search(products, q, limit = 6) {
  const kws = (q.keywords || []).map((k) => String(k).toLowerCase().trim()).filter(Boolean);
  let list = products.filter((p) => inStock(p).length);
  if (kws.length) list = list.filter((p) => { const t = textOf(p); return kws.some((k) => t.includes(k)); });
  if (q.maxPrice != null) list = list.filter((p) => lowestPrice(p) <= q.maxPrice);
  if (q.minPrice != null) list = list.filter((p) => lowestPrice(p) >= q.minPrice);

  const by = q.sort === 'price_low' ? (a, b) => lowestPrice(a) - lowestPrice(b)
    : q.sort === 'price_high' ? (a, b) => lowestPrice(b) - lowestPrice(a)
    : (a, b) => score(b) - score(a) || lowestPrice(b) - lowestPrice(a); // best: budget-er kachhakachhi dami age
  return list.sort(by).slice(0, limit);
}

function imageOf(p) {
  const i = p.image || p.imageUrl || p.thumbnail ||
    (Array.isArray(p.images) ? (p.images[0]?.url || p.images[0]) : null) || p.variants?.[0]?.image;
  return typeof i === 'string' && i.startsWith('https://') ? i : '';
}

function toCard(p) {
  const sizes = [...new Set(inStock(p).map((v) => v.size).filter(Boolean))].join(',');
  return {
    sku: p.sku,
    title: String(p.name || p.title || p.sku).slice(0, 80),
    subtitle: `কোড: ${p.sku} · ${lowestPrice(p)}৳${sizes ? ` · সাইজ: ${sizes}` : ''}`.slice(0, 80),
    image: imageOf(p),
  };
}

// Gemini-te shudhu dorkari tothyo; buy price kokhono jay na
function compact(products) {
  return products.slice(0, CAP).map((p) => ({
    sku: p.sku,
    name: p.name || p.title,
    cat: p.category || '',
    variants: (p.variants || []).map((v) => ({
      vs: v.variantSku, c: v.color, s: v.size, price: priceOf(p, v), stock: Math.min(v.stock ?? 0, 20),
    })),
  }));
}

module.exports = { inCollection, priceOf, scope, search, toCard, compact };
