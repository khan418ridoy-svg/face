'use strict';

/**
 * Facebook Messenger Order Bot
 * Product search, variant selection, stock validation,
 * customer information, delivery, confirmation and order save.
 */

const crypto = require('crypto');
const db = require('../../config/firebase');
const gemini = require('../ai/gemini.service');
const fb = require('../channels/facebook.service');

const { getPageConfig, markTokenInvalid } = require('./pages.service');
const {
  blankOrder,
  loadSession,
  saveSession,
} = require('./session.service');

const {
  ensureFresh,
  peekProducts,
  peekCollections,
} = require('../products.service');

const cat = require('./catalog.service');
const trace = require('./trace.service');
const {
  saveOrderWithStock,
} = require('../order/stockMovement.service');

// --------------------------------------------------
// CONFIG
// --------------------------------------------------

const PHONE_RE = /^01[3-9]\d{8}$/;

const HANDOVER_HOURS = Number(process.env.HANDOVER_HOURS);
const HANDOVER_MS =
  (Number.isFinite(HANDOVER_HOURS) && HANDOVER_HOURS > 0
    ? HANDOVER_HOURS
    : 6) * 60 * 60 * 1000;

const SESSION_MINUTES = Number(process.env.SESSION_MINUTES);
const SESSION_MS =
  (Number.isFinite(SESSION_MINUTES) && SESSION_MINUTES > 0
    ? SESSION_MINUTES
    : 30) * 60 * 1000;

const DELIVERY = {
  inside: Number(process.env.DELIVERY_INSIDE_DHAKA ?? 60),
  outside: Number(process.env.DELIVERY_OUTSIDE_DHAKA ?? 120),
};

const PRODUCTS_COLLECTION =
  process.env.PRODUCTS_COLLECTION || 'products';

const ORDERS_COLLECTION =
  process.env.ORDERS_COLLECTION || 'orders';

const CONFIRM_RE =
  /^\s*(ha|han|yes|ok|okay|confirm|thik ache|হ্যাঁ|হ্যা|কনফার্ম|ঠিক আছে)\s*[.!।]*\s*$/i;

const T = {
  fallback:
    'দুঃখিত, একটু সমস্যা হচ্ছে 🙏 একটু পরে আবার লিখুন, অথবা আমাদের প্রতিনিধির সাথে কথা বলুন।',

  handover:
    'ঠিক আছে 😊 আমাদের একজন প্রতিনিধি শীঘ্রই আপনার সাথে কথা বলবেন।',

  noStock:
    'দুঃখিত! 😔 এই মুহূর্তে আপনার চাওয়া প্রোডাক্টটি স্টকে খুঁজে পাচ্ছি না।\n\nতবে আমাদের অন্যান্য কালেকশন থেকে পছন্দের কিছু খুঁজে দিতে পারি। 💚',

  welcome:
    'আসসালামু আলাইকুম 👋 নিশাত ফ্যাশনে স্বাগতম! আমি আপনার পার্সোনাল শপিং অ্যাসিস্ট্যান্ট। কোন কালেকশন দেখতে চান?',

  ask: {
    items: 'কোন প্রোডাক্টটি নিতে চান? কোড বা নাম, সাথে সাইজ ও কালার বলুন।',
    name: 'আপনার নামটি বলবেন?',
    phone: 'মোবাইল নম্বরটি দিন (যেমন 01XXXXXXXXX)।',
    address: 'ডেলিভারির পূর্ণ ঠিকানাটি লিখুন।',
    zone: 'আপনি কি ঢাকার ভেতরে, নাকি ঢাকার বাইরে?',
  },
};

const MAIN_QR = [
  { title: 'দাম', payload: 'Q_PRICE' },
  { title: 'অর্ডার করব', payload: 'Q_ORDER' },
  { title: 'ডেলিভারি চার্জ', payload: 'Q_DELIVERY' },
  { title: '👨‍💼 প্রতিনিধির সাথে কথা', payload: 'Q_HUMAN' },
];

const NO_STOCK_QR = [
  { title: '👖 Pant দেখান', payload: 'Q_PANT' },
  { title: '👕 Shirt দেখান', payload: 'Q_SHIRT' },
  { title: '👨‍💼 প্রতিনিধির সাথে কথা', payload: 'Q_HUMAN' },
];

const QR_TEXT = {
  Q_PRICE: 'দাম কত?',
  Q_ORDER: 'আমি অর্ডার করতে চাই',
  Q_DELIVERY: 'ডেলিভারি চার্জ কত?',
  Q_PANT: 'Pant দেখান',
  Q_SHIRT: 'Shirt দেখান',
};

const ORDER_QR = [
  { title: 'অর্ডার বাতিল', payload: 'ORDER_CANCEL' },
  { title: '👨‍💼 প্রতিনিধির সাথে কথা', payload: 'Q_HUMAN' },
];

const DELIVERY_QR = [
  { title: 'ঢাকার ভেতরে', payload: 'DELIVERY:inside' },
  { title: 'ঢাকার বাইরে', payload: 'DELIVERY:outside' },
];

const CONFIRM_QR = [
  { title: '✅ কনফার্ম', payload: 'CONFIRM_YES' },
  { title: '✏️ পরিবর্তন', payload: 'CONFIRM_NO' },
  { title: 'অর্ডার বাতিল', payload: 'ORDER_CANCEL' },
];

const SYSTEM = `Tumi "Nishat Fashion"-er Messenger-e ekjon smart, modern sales assistant.
Style: shohoj Bangla (customer Banglish/English likhle sei bhashar mix), choto (max 3 line), warm, confident. Dorkare 1-2 ta emoji. Markdown byabohar korbe na.

Shudhu CATALOG-er tothyo bolbe (dam, size, color, product code=sku).
Stock quantity kokhono customer-ke bolbe na.
Customer koto ti nite chay shudhu seta jiggesh korbe.
Stock kom hole shudhu bolbe ei poriman deya sombhob noy.
Catalog-e na thakle bolo ekjon prothinidhi janabe.
Kokhono nijer theke dam/stock/offer baniyo na.

Output shudhu JSON:
{
 "reply": "customer-ke ja bolbe",
 "intent": "info" | "search" | "order" | "handover" | "chitchat",
 "search": {
   "keywords": [],
   "minPrice": null,
   "maxPrice": null,
   "sort": "best" | "price_low" | "price_high"
 },
 "extract": {
   "items": [
     { "variantSku": "", "qty": 1 }
   ],
   "name": "",
   "phone": "",
   "address": "",
   "zone": "inside" | "outside" | ""
 }
}

Rules:
- Customer product khujle ba budget bolle intent "search" dao.
- keywords-e English ar Bangla duto-i dao.
- Product card system nije dekhabe; reply-te product list likhbe na.
- Product code/SKU dile sei product-er sathe match koro.
- Color, size, quantity server quick reply diye ek ek kore nibe.
- ORDER_STATE-er MISSING field gulo ek ek kore jiggesh koro.
- Customer ja bole ni ta baniye likhbe na.
- items-e customer-er puro selected item list dibe.
- variantSku shudhu CATALOG-er "vs" theke nibe.
- Zone: ঢাকার ভেতরে = inside, বাইরে = outside.
- Customer manusher sathe kotha bolte chaile intent handover.
- Delivery charge: ঢাকার ভেতরে ${DELIVERY.inside} টাকা, ঢাকার বাইরে ${DELIVERY.outside} টাকা।
- Customer age dekhano ekta product-er por order korte chaile oi product bujhbe.
- extract/search-e customer ja boleche shudhu tai dibe.
`;

const recentBot = new Map();
const seen = new Map();

// --------------------------------------------------
// COMMON HELPERS
// --------------------------------------------------

function isDup(mid) {
  if (!mid) return false;

  const now = Date.now();

  for (const [key, time] of seen) {
    if (now - time > 10 * 60 * 1000) {
      seen.delete(key);
    }
  }

  return seen.has(String(mid));
}

function rememberMessage(mid) {
  if (!mid) return;

  seen.set(String(mid), Date.now());

  // Prevent unbounded in-memory growth.
  if (seen.size > 5000) {
    const oldest = seen.keys().next().value;
    if (oldest) seen.delete(oldest);
  }
}

const UP = (value) =>
  String(value ?? '').trim().toLocaleUpperCase();

const NORMAL = (value) =>
  String(value ?? '').trim().toLocaleLowerCase();

const num = (value) =>
  value === null ||
  value === undefined ||
  value === '' ||
  !Number.isFinite(Number(value))
    ? null
    : Number(value);

const normPhone = (value = '') =>
  String(value)
    .replace(/[০-৯]/g, (digit) => '০১২৩৪৫৬৭৮৯'.indexOf(digit))
    .replace(/[^\d+]/g, '')
    .replace(/^\+?88/, '');

const safeText = (value, max = 200) =>
  String(value ?? '').trim().slice(0, max);

const missingOf = (order) =>
  [
    !Array.isArray(order.items) || !order.items.length
      ? 'items'
      : '',
    !order.name ? 'name' : '',
    !order.phone ? 'phone' : '',
    !order.address ? 'address' : '',
    !order.zone ? 'zone' : '',
  ].filter(Boolean);

const labelOf = (variant) =>
  [
    variant.color,
    variant.size,
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 40) || String(variant.variantSku || 'Variant');

// --------------------------------------------------
// NORMALIZATION
// --------------------------------------------------

function normalizeProduct(input) {
  if (!input || typeof input !== 'object') return null;

  // Catalog service owns the canonical product schema.
  return cat.normalizeProduct(input);
}

function normalizeVariantSku(value) {
  return UP(value);
}

function getActiveInStockVariants(product) {
  const normalized = normalizeProduct(product);
  if (!normalized) return [];

  return (normalized.variants || []).filter((variant) =>
    variant.active !== false &&
    Number(variant.stock) > 0 &&
    Boolean(variant.variantSku)
  );
}

function buildIndex(products) {
  const map = new Map();

  for (const rawProduct of Array.isArray(products) ? products : []) {
    const product = normalizeProduct(rawProduct);

    if (!product || !cat.isProductActive(product)) continue;

    for (const variant of product.variants || []) {
      const sku = normalizeVariantSku(variant.variantSku);

      if (!sku || variant.active === false) continue;

      map.set(sku, {
        p: product,
        v: variant,
      });
    }
  }

  return map;
}

// --------------------------------------------------
// PRICE AND STOCK VALIDATION
// --------------------------------------------------

function priceOrder(order, index) {
  const lines = [];
  const problems = [];
  let subtotal = 0;

  const items = Array.isArray(order.items)
    ? order.items
    : [];

  for (const item of items) {
    const sku = normalizeVariantSku(item.variantSku);
    const qty = Number(item.qty);

    if (!sku) {
      problems.push('একটি পণ্যের Variant SKU পাওয়া যায়নি');
      continue;
    }

    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      problems.push(`${sku}: সঠিক পরিমাণ দেওয়া হয়নি`);
      continue;
    }

    const hit = index.get(sku);

    if (!hit) {
      problems.push(`${item.variantSku} পাওয়া যায়নি`);
      continue;
    }

    const { p, v } = hit;

    if (!cat.isProductActive(p) || v.active === false) {
      problems.push(`${p.name || p.title} বর্তমানে বিক্রির জন্য নেই`);
      continue;
    }

    const stock = Math.max(0, Math.floor(Number(v.stock) || 0));

    if (stock < qty) {
      problems.push(
  `${p.name || p.title} (${labelOf(v)}) — চাওয়া পরিমাণটি বর্তমানে পাওয়া যাচ্ছে না।`
);
      // Critical: under-stocked item must never enter order total.
      continue;
    }

    const price = cat.priceOf(p, v);

    if (!Number.isFinite(price) || price <= 0) {
      problems.push(`${p.name || p.title} এর সঠিক মূল্য পাওয়া যায়নি`);
      continue;
    }

    const lineTotal = price * qty;

    lines.push({
      productId: String(p.id || ''),
      productSku: String(p.sku || ''),
      variantId: String(v.id || v.variantId || ''),
      variantSku: String(v.variantSku || ''),
      name: String(p.name || p.title || 'প্রোডাক্ট'),
      color: String(v.color || ''),
      size: String(v.size || ''),
      qty,
      price,
      lineTotal,
    });

    subtotal += lineTotal;
  }

  const delivery =
    order.zone === 'inside'
      ? DELIVERY.inside
      : order.zone === 'outside'
        ? DELIVERY.outside
        : null;

  if (delivery === null || !Number.isFinite(delivery) || delivery < 0) {
    problems.push('ডেলিভারি এলাকা সঠিকভাবে নির্বাচন করা হয়নি');
  }

  return {
    lines,
    problems,
    subtotal,
    delivery: delivery ?? 0,
    total: subtotal + (delivery ?? 0),
  };
}

// --------------------------------------------------
// ORDER SUMMARY
// --------------------------------------------------

function summaryText(order, priced) {
  const lines = priced.lines.map((line, index) =>
    `${index + 1}) ${line.name}${
      line.color || line.size
        ? ` (${[line.color, line.size].filter(Boolean).join('/')})`
        : ''
    } × ${line.qty} = ${line.lineTotal}৳`
  );

  return [
    '🧾 আপনার অর্ডারের বিবরণ:',
    '',
    ...lines,
    '',
    `সাবটোটাল: ${priced.subtotal}৳`,
    `ডেলিভারি চার্জ: ${priced.delivery}৳`,
    `সর্বমোট: ${priced.total}৳`,
    '',
    `নাম: ${order.name}`,
    `ফোন: ${order.phone}`,
    `ঠিকানা: ${order.address}`,
    `এলাকা: ${order.zone === 'inside' ? 'ঢাকার ভেতরে' : 'ঢাকার বাইরে'}`,
    '',
    'সব তথ্য ঠিক থাকলে কনফার্ম করুন 👇',
  ].join('\n');
}

function makeOrderId() {
  const date = new Date()
    .toISOString()
    .slice(2, 10)
    .replace(/-/g, '');

  return `NF${date}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

// --------------------------------------------------
// ORDER FLOW HELPERS
// --------------------------------------------------

function nextStep(session, index, lead = '') {
  const order = session.order;
  const missing = missingOf(order);

  if (missing.length) {
    return {
      text: `${lead ? `${lead}\n\n` : ''}${T.ask[missing[0]]}`,
      qr: missing[0] === 'zone' ? DELIVERY_QR : ORDER_QR,
    };
  }

  const priced = priceOrder(order, index);

  if (priced.problems.length) {
    session.awaitingConfirm = false;

    return {
      text:
        'দুঃখিত, অর্ডারটি যাচাই করতে সমস্যা হয়েছে:\n' +
        priced.problems.join('\n') +
        '\n\nদয়া করে পণ্যের পরিমাণ বা তথ্য ঠিক করুন।',
      qr: ORDER_QR,
    };
  }

  session.awaitingConfirm = true;

  return {
    text: summaryText(order, priced),
    qr: CONFIRM_QR,
  };
}

function addVariant(session, product, variant, qty = 1) {
  const order = session.order;

  if (!Array.isArray(order.items)) {
    order.items = [];
  }

  const sku = normalizeVariantSku(variant.variantSku);

  const existing = order.items.find(
    (item) => normalizeVariantSku(item.variantSku) === sku
  );

  if (existing) {
    existing.qty = Number(existing.qty || 0) + qty;
  } else {
    order.items.push({
      variantSku: String(variant.variantSku),
      qty,
    });
  }

  session.lastSelectedProduct = {
    sku: String(product.sku || ''),
    name: String(product.name || product.title || ''),
  };

  return `✅ ${product.name || product.title} (${labelOf(variant)}) × ${qty} যোগ হয়েছে — ${cat.priceOf(product, variant) * qty}৳`;
}

// --------------------------------------------------
// COLOR / SIZE / QUANTITY PICKERS
// --------------------------------------------------

function variantPicker(product, variants) {
  const available = (Array.isArray(variants) ? variants : [])
    .filter((variant) =>
      variant.active !== false &&
      Number(variant.stock) > 0 &&
      variant.variantSku
    );

  if (!available.length) {
    return {
      text: T.noStock,
      qr: NO_STOCK_QR,
    };
  }

  const colors = [
    ...new Map(
      available
        .filter((variant) => safeText(variant.color))
        .map((variant) => [
          NORMAL(variant.color),
          safeText(variant.color),
        ])
    ).values(),
  ];

  if (colors.length) {
    return {
      text: `${product.name || product.title} (কোড: ${product.sku || ''}) — কোন রঙটি নিতে চান?`,
      qr: colors.slice(0, 13).map((color) => {
        const first = available.find(
          (variant) => NORMAL(variant.color) === NORMAL(color)
        );

        return {
          title: color.slice(0, 20),
          payload: 'COLOR:' + encodeURIComponent(first.variantSku),
        };
      }),
    };
  }

  return {
    text: `${product.name || product.title} — কোন সাইজটি নিতে চান?`,
    qr: available.slice(0, 13).map((variant) => ({
      title: String(variant.size || labelOf(variant)).slice(0, 20),
      payload: 'VAR:' + encodeURIComponent(variant.variantSku),
    })),
  };
}

function sizePicker(product, color, variants) {
  const sameColor = (Array.isArray(variants) ? variants : [])
    .filter((variant) =>
      variant.active !== false &&
      Number(variant.stock) > 0 &&
      NORMAL(variant.color) === NORMAL(color) &&
      variant.variantSku
    );

  if (!sameColor.length) {
    return variantPicker(product, getActiveInStockVariants(product));
  }

  return {
    text: `${product.name || product.title} — ${color} রঙের কোন সাইজটি নিতে চান?`,
    qr: sameColor.slice(0, 13).map((variant) => ({
      title: String(variant.size || labelOf(variant)).slice(0, 20),
      payload: 'VAR:' + encodeURIComponent(variant.variantSku),
    })),
  };
}

function quantityPicker(product, variant) {
  const stock = Math.max(
    0,
    Math.floor(Number(variant.stock) || 0)
  );

  const max = 10;

  if (!max) {
    return {
      text: 'দুঃখিত! এই ভ্যারিয়েন্টটি এখন স্টকে নেই।',
      qr: variantPicker(product, getActiveInStockVariants(product)).qr,
    };
  }

  return {
   text: `${product.name || product.title} (${labelOf(variant)}) — কতটি নিতে চান?`,
    qr: Array.from({ length: max }, (_, index) => {
      const qty = index + 1;

      return {
        title: `${qty}টি`,
        payload: `QTY:${encodeURIComponent(variant.variantSku)}:${qty}`,
      };
    }),
  };
}

// --------------------------------------------------
// FIRESTORE PRODUCT REFRESH
// --------------------------------------------------

async function refreshProduct(rawProduct) {
  if (!rawProduct) return null;

  const product = normalizeProduct(rawProduct);
  const id = String(product?.id || rawProduct.productId || '');

  if (!id) {
    console.error('[bot] Cannot refresh product: product ID missing');
    return null;
  }

  try {
    const snapshot = await db
      .collection(PRODUCTS_COLLECTION)
      .doc(id)
      .get();

    if (!snapshot.exists) return null;

    // Critical: normalize freshly fetched Firestore product.
    return normalizeProduct({
      id: snapshot.id,
      ...snapshot.data(),
    });
  } catch (error) {
    console.error('[bot] Product refresh failed:', error.message);
    return null;
  }
}

// --------------------------------------------------
// DELIVERY HELPERS
// --------------------------------------------------

function deliveryZone(text = '') {
  const value = String(text).toLowerCase();

  if (
    /(ঢাকার\s*(ভেতরে|ভিতরে)|ঢাকা\s*সিটির?\s*ভেতরে|inside\s*dhaka|dhaka\s*(city|inside))/i.test(value)
  ) {
    return 'inside';
  }

  if (
    /(ঢাকার\s*বাইরে|ঢাকা\s*র? বাইরে|outside\s*dhaka|outside\s*of\s*dhaka)/i.test(value)
  ) {
    return 'outside';
  }

  return '';
}

function isDeliveryQuestion(text = '') {
  return /(ডেলিভারি|delivery|shipping)\s*(চার্জ|খরচ|ফি|charge|cost|fee)?|(চার্জ|খরচ)\s*(কত|কতো|কী)/i.test(
    String(text)
  );
}

function deliveryAnswer(zone) {
  const amount = zone === 'inside'
    ? DELIVERY.inside
    : DELIVERY.outside;

  const area = zone === 'inside'
    ? 'ঢাকার ভেতরে'
    : 'ঢাকার বাইরে';

  return {
    text: `${area} ডেলিভারি চার্জ ${amount} টাকা। 😊 আর কিছু জানতে চান?`,
    qr: MAIN_QR,
  };
}

// --------------------------------------------------
// GEMINI
// --------------------------------------------------

async function askGemini({ session, products, index, text, images }) {
  const order = session.order;

  const state = {
    items: (order.items || []).map((item) => {
      const hit = index.get(UP(item.variantSku));

      return {
        variantSku: item.variantSku,
        name: hit?.p?.name || hit?.p?.title || '',
        color: hit?.v?.color || '',
        size: hit?.v?.size || '',
        qty: item.qty,
      };
    }),

    name: order.name,
    phone: order.phone,
    address: order.address,
    zone: order.zone,
  };

  const prompt =
    `CATALOG:\n${JSON.stringify(cat.compact(products))}\n\n` +
    `ORDER_STATE: ${JSON.stringify(state)}\n` +
    `MISSING: ${JSON.stringify(missingOf(order))}\n\n` +
    `CUSTOMER: ${text || '(ছবি পাঠিয়েছে)'}`;

  const parts = [
    { text: prompt },
    ...(Array.isArray(images) ? images.slice(0, 2) : []).map((image) => ({
      inlineData: {
        mimeType: image.mimeType,
        data: image.data,
      },
    })),
  ];

  const result = await gemini.generateJSON(parts, SYSTEM, {
    timeoutMs: 9000,
    maxAttempts: 4,
  });

  if (!result || !result.json || typeof result.json !== 'object') {
    throw new Error('Gemini returned an invalid Facebook Bot response');
  }

  return result.json;
}

// --------------------------------------------------
// REFRESH ORDER VARIANTS FROM FIRESTORE
// --------------------------------------------------

async function freshenIndex(order, index) {
  const ids = new Set();

  for (const item of order.items || []) {
    const hit = index.get(UP(item.variantSku));

    if (hit?.p?.id) {
      ids.add(String(hit.p.id));
    }
  }

  for (const id of ids) {
    try {
      const snapshot = await db
        .collection(PRODUCTS_COLLECTION)
        .doc(id)
        .get();

      if (!snapshot.exists) {
        // Remove stale variants belonging to deleted product.
        for (const [sku, hit] of index.entries()) {
          if (String(hit.p?.id) === id) index.delete(sku);
        }
        continue;
      }

      const product = normalizeProduct({
        id: snapshot.id,
        ...snapshot.data(),
      });

      // Remove old variant records before adding fresh ones.
      for (const [sku, hit] of index.entries()) {
        if (String(hit.p?.id) === id) index.delete(sku);
      }

      if (!cat.isProductActive(product)) continue;

      for (const variant of product.variants || []) {
        const sku = UP(variant.variantSku);

        if (!sku || variant.active === false) continue;

        index.set(sku, {
          p: product,
          v: variant,
        });
      }
    } catch (error) {
      console.error(
        '[bot] Could not refresh order product:',
        id,
        error.message
      );
      throw new Error('অর্ডারের পণ্যের সর্বশেষ স্টক যাচাই করা যায়নি।');
    }
  }
}

// --------------------------------------------------
// CONFIRM ORDER
// --------------------------------------------------

async function confirmOrder({
  session,
  cfg,
  psid,
  pageId,
  index,
  dry,
  tr,
}) {
  const order = session.order;
  const missing = missingOf(order);

  if (missing.length) {
    return {
      text: T.ask[missing[0]],
      qr: missing[0] === 'zone' ? DELIVERY_QR : ORDER_QR,
    };
  }

  // Never confirm from an old product cache.
  await freshenIndex(order, index);

  const priced = priceOrder(order, index);

  if (priced.problems.length || !priced.lines.length) {
    session.awaitingConfirm = false;

    return {
      text:
        'দুঃখিত, অর্ডারটি আবার যাচাই করতে সমস্যা হয়েছে:\n' +
        priced.problems.join('\n'),
      qr: ORDER_QR,
    };
  }

  const orderId = makeOrderId();

  const draft = {
    orderId,
    source: 'facebook',
    isOrder: true,
    pageId,

    customer: {
      name: order.name,
      phone: order.phone,
      address: order.address,
      zone: order.zone,
    },

    items: priced.lines,
    subtotal: priced.subtotal,
    deliveryCharge: priced.delivery,
    total: priced.total,

    note: '',
    issues: [],
    needsReview: false,
    status: 'pending',
    adminSeen: false,

    channel: {
      type: 'facebook_messenger',
      senderId: psid,
    },

    createdAt: new Date().toISOString(),
    createdAtMs: Date.now(),
  };

  tr.begin('save');

  if (!dry) {
    // Create prevents accidental overwrite of an existing order ID.
    await saveOrderWithStock(draft);

    if (process.env.ADMIN_PSID) {
      fb.sendMessage(
        cfg.accessToken,
        process.env.ADMIN_PSID,
        `🛒 নতুন অর্ডার ${orderId}\n${order.name} - ${order.phone}\nমোট ${priced.total}৳`
      ).catch((error) => {
        console.error('[bot] Admin notification failed:', error.message);
      });
    }
  }

  tr.end('save');

  session.order = blankOrder();
  session.awaitingConfirm = false;
  session.lastSelectedProduct = null;
  session.lastShownProducts = [];

  return {
    text:
      `✅ আপনার অর্ডার কনফার্ম হয়েছে!\n` +
      `অর্ডার আইডি: ${orderId}\n` +
      `মোট: ${priced.total}৳\n` +
      `আমরা শীঘ্রই যোগাযোগ করব। ধন্যবাদ 💚` +
      (dry ? '\n(টেস্ট মোড: অর্ডার সেভ হয়নি)' : ''),
    qr: [],
    orderId,
  };
}






function isOrderStatusQuery(value = '') {
  const text = NORMAL(value)
    .replace(/[?!.।,،]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const hasOrder =
    /(অর্ডার|order|orders)/i.test(text);

  if (!hasOrder) return false;

  // Explicit order ownership or lookup wording.
  const personalOrder =
    /(আমার|নিজের|amar|amr|my|mine)/i.test(text);

  const lookupWords =
    /(কোথায়|কোথায়|কই|কতদিন|কবে|এখনো|এখনও|আসেনি|আসে নাই|পাইনি|পাই নাই|পৌঁছায়নি|পৌঁছায়নি|পৌঁছেনি|স্ট্যাটাস|অবস্থা|চেক|দেখান|দেখবো|খবর|আপডেট|কোথায় আছে|কোথায় আছে|where|status|check|update|track|tracking|kotay|kothay|koi|kobe|koto din|asheni|ase nai|paini|pai nai|pouchayni|obostha)/i.test(text);

  return personalOrder || lookupWords;
}

async function getCustomerOrderStatus({
  psid,
  pageId,
  session,
  showMore = false,
}) {
  try {
    const snapshot = await db
      .collection(ORDERS_COLLECTION)
      .where('channel.senderId', '==', String(psid))
      .get();

    const orders = snapshot.docs
      .map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }))
      .filter((order) =>
        !order.pageId ||
        String(order.pageId) === String(pageId)
      )
      .sort((a, b) => {
        const getTime = (order) => {
          if (Number(order.createdAtMs) > 0) {
            return Number(order.createdAtMs);
          }

          if (order.createdAt?.toMillis) {
            return order.createdAt.toMillis();
          }

          if (order.createdAt?._seconds) {
            return order.createdAt._seconds * 1000;
          }

          return Date.parse(order.createdAt || '') || 0;
        };

        return getTime(b) - getTime(a);
      });

    if (!orders.length) {
      session.orderLookupOffset = 0;

      return {
        text:
          'এই Messenger অ্যাকাউন্ট থেকে কোনো অর্ডার খুঁজে পাইনি। 😊\n' +
          'যে Facebook অ্যাকাউন্ট দিয়ে অর্ডার করেছিলেন, সেই অ্যাকাউন্ট থেকে মেসেজ দিন।',
        qr: MAIN_QR,
      };
    }

    let offset = showMore
      ? Math.max(0, Number(session.orderLookupOffset) || 0)
      : 0;

    // Avoid showing an empty page if the offset is outdated.
    if (offset >= orders.length) {
      offset = 0;
    }

    const currentOrders = orders.slice(offset, offset + 3);
    const nextOffset = offset + currentOrders.length;
    const hasMore = nextOffset < orders.length;

    session.orderLookupOffset = hasMore ? nextOffset : 0;

    const statusLabels = {
      pending: 'অর্ডার গ্রহণ করা হয়েছে — অপেক্ষমাণ',
      confirmed: 'অর্ডার কনফার্ম হয়েছে',
      processing: 'অর্ডার প্রস্তুত করা হচ্ছে',
      shipped: 'অর্ডার পাঠানো হয়েছে',
      delivered: 'অর্ডার ডেলিভারি সম্পন্ন হয়েছে',
      cancelled: 'অর্ডার বাতিল হয়েছে',
    };

    const lines = currentOrders.map((order, index) => {
      const items = Array.isArray(order.items)
        ? order.items
        : [];

      const products = items.map((item) => {
        const variant = [
          item.color,
          item.size,
        ].filter(Boolean).join('/');

        return (
          `${safeText(item.name || 'প্রোডাক্ট', 70)}` +
          `${variant ? ` (${variant})` : ''}` +
          ` × ${Number(item.qty) || 1}`
        );
      });

      const status = NORMAL(order.status || 'pending');

      return [
        `${offset + index + 1}. অর্ডার আইডি: ${safeText(order.orderId || order.id, 50)}`,
        `পণ্য: ${products.join(', ') || 'তথ্য পাওয়া যায়নি'}`,
        `মোট: ${Number(order.total || 0).toLocaleString('bn-BD')} টাকা`,
        `স্ট্যাটাস: ${statusLabels[status] || safeText(order.status || 'অপেক্ষমাণ', 40)}`,
      ].join('\n');
    });

    const quickReplies = hasMore
      ? [
          {
            title: 'আরও অর্ডার দেখুন',
            payload: 'MORE_ORDERS',
          },
          ...MAIN_QR,
        ]
      : MAIN_QR;

    return {
      text:
        `আপনার ${showMore ? 'পরবর্তী ' : 'সর্বশেষ ' }অর্ডারের তথ্য 😊\n\n` +
        lines.join('\n\n') +
        (hasMore
          ? '\n\nআরও অর্ডার দেখতে নিচের বাটনে চাপ দিন।'
          : '\n\nএগুলোই আপনার সর্বশেষ অর্ডার। আর কিছু জানতে চান?'),
      qr: quickReplies,
    };
  } catch (error) {
    console.error(
      '[bot] Customer order lookup failed:',
      error.message
    );

    return {
      text:
        'দুঃখিত! এই মুহূর্তে অর্ডারের তথ্য দেখা যাচ্ছে না। একটু পরে আবার চেষ্টা করুন। 🙏',
      qr: MAIN_QR,
    };
  }
}



// --------------------------------------------------
// MAIN DECISION ENGINE
// --------------------------------------------------

async function decide({
  cfg,
  session,
  psid,
  pageId,
  text,
  payload,
  images,
  dry,
  tr,
})
 {
  const order = session.order;

  // Normalize older/malformed session values.
  if (!Array.isArray(order.items)) order.items = [];

  text = safeText(text, 10000);
  payload = safeText(payload, 1000);

  // Customer order status lookup.
// Must run before product search and Gemini.

  // Customer order status lookup.
  // Must run before product search and Gemini.
  if (
    isOrderStatusQuery(text) ||
    payload === 'MORE_ORDERS'
  ) {
    return getCustomerOrderStatus({
      psid,
      pageId,
      session,
      showMore: payload === 'MORE_ORDERS',
    });
  }


  const allCollections = peekCollections();

  const allowed =
    cfg.mode === 'selected'
      ? allCollections.filter((collection) =>
          (cfg.collectionIds || []).map(String).includes(String(collection.id))
        )
      : allCollections;

  const multi = allowed.length > 1;

  const qrMain = multi
    ? [
        ...MAIN_QR,
        { title: 'কালেকশন বদলান', payload: 'COLLECTIONS' },
      ]
    : MAIN_QR;

  if (
    session.collectionId &&
    session.collectionId !== '*' &&
    !allowed.some((collection) =>
      String(collection.id) === String(session.collectionId)
    )
  ) {
    session.collectionId = null;
  }

  // Human handover.
  if (payload === 'Q_HUMAN') {
    session.handover = {
      on: true,
      at: Date.now(),
    };

    return {
      text: T.handover,
      qr: [],
    };
  }

  // Cancel current order.
  if (payload === 'ORDER_CANCEL') {
    session.order = blankOrder();
    session.awaitingConfirm = false;
    session.lastSelectedProduct = null;

    return {
      text: 'আপনার অর্ডার বাতিল করা হয়েছে। আর কিছু দেখতে চান?',
      qr: qrMain,
    };
  }

  // User wants to edit order before confirmation.
  if (payload === 'CONFIRM_NO') {
    session.awaitingConfirm = false;

    return {
      text:
        'ঠিক আছে 😊 কী পরিবর্তন করতে চান বলুন। পণ্যের কোড, রঙ, সাইজ, পরিমাণ অথবা ঠিকানা লিখতে পারেন।',
      qr: ORDER_QR,
    };
  }

  // Collection selection.
  if (payload.startsWith('COL:')) {
    const id = payload.slice(4);

    if (
      id !== '*' &&
      !allowed.some((collection) =>
        String(collection.id) === String(id)
      )
    ) {
      return {
        text: 'এই কালেকশনটি এখন পাওয়া যাচ্ছে না। অন্যটি বেছে নিন।',
        qr: qrMain,
      };
    }

    session.collectionId = id;

    const name =
      id === '*'
        ? 'সব'
        : allowed.find((collection) =>
            String(collection.id) === String(id)
          )?.name || id;

    return {
      text: `${name} কালেকশন বেছে নিয়েছেন ✨ কী দেখতে চান?`,
      qr: qrMain,
    };
  }

  if (QR_TEXT[payload]) {
    text = QR_TEXT[payload];
  }

  // Delivery quick replies.
  if (
    payload === 'DELIVERY:inside' ||
    payload === 'DELIVERY:outside'
  ) {
    return deliveryAnswer(
      payload.endsWith('inside') ? 'inside' : 'outside'
    );
  }

  if (isDeliveryQuestion(text)) {
    const zone = deliveryZone(text);

    if (zone) return deliveryAnswer(zone);

    return {
      text: 'আপনি কি ঢাকার ভেতরে, নাকি ঢাকার বাইরে ডেলিভারি নিতে চান?',
      qr: DELIVERY_QR,
    };
  }

  const isGreeting = !text || text.length <= 15;
  const needMenu = multi && !session.collectionId;

  if (
    payload === 'COLLECTIONS' ||
    (needMenu &&
      isGreeting &&
      (!session.lastShownProducts?.length || payload === 'GET_STARTED'))
  ) {
    return {
      text: T.welcome,
      qr: [
        ...allowed.slice(0, 11).map((collection) => ({
          title: String(collection.name || collection.id).slice(0, 20),
          payload: 'COL:' + collection.id,
        })),
        {
          title: 'সব দেখুন',
          payload: 'COL:*',
        },
      ],
    };
  }

  const products = cat.scope(
    peekProducts(),
    cfg,
    session,
    allowed
  );

  if (!products.length) {
    return {
      text: T.noStock,
      qr: NO_STOCK_QR,
    };
  }

  const index = buildIndex(products);

  // ------------------------------------------------
  // START ORDER BY PRODUCT SKU
  // ------------------------------------------------

  if (payload.startsWith('ORDER:')) {
    const sku = payload.slice(6);

    const cached =
      products.find((product) => UP(product.sku) === UP(sku)) ||
      peekProducts().find((product) => UP(product.sku) === UP(sku));

    const product = await refreshProduct(cached);
    const variants = getActiveInStockVariants(product);

    if (!product || !variants.length) {
      return { text: T.noStock, qr: NO_STOCK_QR };
    }

    return variantPicker(product, variants);
  }
    // ------------------------------------------------
  // COLOR SELECTION
  // ------------------------------------------------

  if (payload.startsWith('COLOR:')) {
    const encodedSku = payload.slice(6);
    let variantSku = '';

    try {
      variantSku = decodeURIComponent(encodedSku);
    } catch (_) {
      variantSku = encodedSku;
    }

    const selected =
      index.get(UP(variantSku)) ||
      buildIndex(peekProducts()).get(UP(variantSku));

    if (!selected) {
      return { text: T.noStock, qr: NO_STOCK_QR };
    }

    const product = await refreshProduct(selected.p);

    if (!product) {
      return { text: T.noStock, qr: NO_STOCK_QR };
    }

    const variants = getActiveInStockVariants(product);

    const selectedVariant = (product.variants || []).find(
      (variant) =>
        UP(variant.variantSku) === UP(variantSku) &&
        variant.active !== false
    );

    if (!selectedVariant) {
      return {
        text: 'দুঃখিত! এই রঙটি আর পাওয়া যাচ্ছে না। অন্য রঙ বেছে নিন।',
        qr: variantPicker(product, variants).qr,
      };
    }

    const selectedColor = safeText(selectedVariant.color);

    if (!selectedColor) {
      return {
        text: 'এই ভ্যারিয়েন্টের রঙ পাওয়া যায়নি। আবার পণ্য নির্বাচন করুন।',
        qr: variantPicker(product, variants).qr,
      };
    }

    const sameColor = variants.filter(
      (variant) =>
        NORMAL(variant.color) === NORMAL(selectedColor)
    );

    if (!sameColor.length) {
      return {
        text: 'দুঃখিত! এই রঙের কোনো সাইজ এখন স্টকে নেই। অন্য রঙ বেছে নিন।',
        qr: variantPicker(product, variants).qr,
      };
    }

    for (const variant of sameColor) {
      index.set(UP(variant.variantSku), {
        p: product,
        v: variant,
      });
    }

    return sizePicker(product, selectedColor, sameColor);
  }

  // ------------------------------------------------
  // SIZE / VARIANT SELECTION
  // ------------------------------------------------

  if (payload.startsWith('VAR:')) {
    let sku = payload.slice(4);

    try {
      sku = decodeURIComponent(sku);
    } catch (_) {
      // Keep original payload.
    }

    const hit =
      index.get(UP(sku)) ||
      buildIndex(peekProducts()).get(UP(sku));

    if (!hit) {
      return { text: T.noStock, qr: NO_STOCK_QR };
    }

    const product = await refreshProduct(hit.p);

    if (!product) {
      return { text: T.noStock, qr: NO_STOCK_QR };
    }

    const freshVariant = (product.variants || []).find(
      (variant) =>
        UP(variant.variantSku) === UP(sku) &&
        variant.active !== false
    );

    if (!freshVariant || Number(freshVariant.stock) <= 0) {
      const available = getActiveInStockVariants(product);

      return {
        text: 'দুঃখিত! এই সাইজটি এখন স্টকে নেই। অন্য সাইজ বা রঙ বেছে নিন।',
        qr: variantPicker(product, available).qr,
      };
    }

    index.set(UP(freshVariant.variantSku), {
      p: product,
      v: freshVariant,
    });

    return quantityPicker(product, freshVariant);
  }

  // ------------------------------------------------
  // QUANTITY SELECTION
  // ------------------------------------------------

  if (payload.startsWith('QTY:')) {
    const raw = payload.slice(4);
    const separator = raw.lastIndexOf(':');

    const encodedSku =
      separator >= 0 ? raw.slice(0, separator) : '';

    const qty =
      separator >= 0 ? Number(raw.slice(separator + 1)) : 0;

    let sku = '';

    try {
      sku = decodeURIComponent(encodedSku);
    } catch (_) {
      sku = encodedSku;
    }

    const hit =
      index.get(UP(sku)) ||
      buildIndex(peekProducts()).get(UP(sku));

    if (
      !hit ||
      !Number.isInteger(qty) ||
      qty < 1 ||
      qty > 10
    ) {
      return {
        text: 'পরিমাণটি বুঝতে পারিনি। আবার সাইজ নির্বাচন করুন।',
        qr: hit
          ? quantityPicker(hit.p, hit.v).qr
          : NO_STOCK_QR,
      };
    }

    // Always refresh before accepting quantity.
    const product = await refreshProduct(hit.p);

    if (!product) {
      return { text: T.noStock, qr: NO_STOCK_QR };
    }

    const variant = (product.variants || []).find(
      (item) =>
        UP(item.variantSku) === UP(sku) &&
        item.active !== false
    );

    if (!variant) {
      return {
        text: 'দুঃখিত! এই ভ্যারিয়েন্টটি আর পাওয়া যাচ্ছে না।',
        qr: variantPicker(product, getActiveInStockVariants(product)).qr,
      };
    }

    const existing = order.items.find(
      (item) => UP(item.variantSku) === UP(sku)
    );

    const alreadyInOrder = existing
      ? Math.max(0, Number(existing.qty) || 0)
      : 0;

    const remaining =
      Math.max(0, Number(variant.stock) || 0) - alreadyInOrder;

       if (remaining <= 0) {
      return {
        text:
          'দুঃখিত! এই ভ্যারিয়েন্টটি এখন স্টকে নেই। অন্য সাইজ বা রঙ বেছে নিন।',
        qr: variantPicker(
          product,
          getActiveInStockVariants(product)
        ).qr,
      };
    }

    if (qty > remaining) {
      return {
        text:
          'দুঃখিত! এই পরিমাণটি এখন দেওয়া সম্ভব হচ্ছে না। কম পরিমাণ লিখুন।',
        qr: [],
      };
    }

    index.set(UP(variant.variantSku), {
      p: product,
      v: variant,
    });

    const addedText = addVariant(
      session,
      product,
      variant,
      qty
    );

    return nextStep(session, index, addedText);
  }

  // ------------------------------------------------
  // CONFIRM ORDER
  // ------------------------------------------------

  if (
    payload === 'CONFIRM_YES' ||
    (session.awaitingConfirm && CONFIRM_RE.test(text))
  ) {
    return confirmOrder({
      session,
      cfg,
      psid,
      pageId,
      index,
      dry,
      tr,
    });
  }

  // ------------------------------------------------
  // ORDER FROM LAST SHOWN PRODUCT
  // ------------------------------------------------

  const orderRequest =
    /(অর্ডার\s*(করতে|করব|দিতে)|নিতে\s*চাই|কিনতে\s*চাই|order\s*(korte|korbo|dibo)|buy\s*it)/i.test(
      String(text)
    );

  if (
    orderRequest &&
    !order.items.length &&
    Array.isArray(session.lastShownProducts) &&
    session.lastShownProducts.length
  ) {
    const shown = session.lastShownProducts;
    const lower = String(text).toLowerCase();

    const selected =
      shown.find(
        (item) =>
          (item.sku && lower.includes(String(item.sku).toLowerCase())) ||
          (item.name && lower.includes(String(item.name).toLowerCase()))
      ) ||
      (shown.length === 1 ? shown[0] : null);

    if (!selected) {
      return {
        text: 'স্যার, আপনি কোন পণ্যটি নিতে চাচ্ছেন?',
        qr: shown.slice(0, 13).map((item) => ({
          title: String(item.name || item.sku).slice(0, 20),
          payload: 'ORDER:' + item.sku,
        })),
      };
    }

    const cachedProduct =
      products.find((product) =>
        UP(product.sku) === UP(selected.sku)
      ) ||
      peekProducts().find((product) =>
        UP(product.sku) === UP(selected.sku)
      );

    const selectedProduct = await refreshProduct(cachedProduct);
    const available = getActiveInStockVariants(selectedProduct);

    if (selectedProduct && available.length) {
      return variantPicker(selectedProduct, available);
    }

    return {
      text: T.noStock,
      qr: NO_STOCK_QR,
    };
  }

  // ------------------------------------------------
  // EMPTY MESSAGE
  // ------------------------------------------------

  if (!text && (!Array.isArray(images) || !images.length)) {
    return {
      text: 'মেসেজটি বুঝতে পারিনি 🙏 নিচের অপশন থেকে বেছে নিন।',
      qr: qrMain,
    };
  }

  // ------------------------------------------------
  // GEMINI RESPONSE
  // ------------------------------------------------

  const ai = await askGemini({
    session,
    products,
    index,
    text,
    images: Array.isArray(images) ? images : [],
  });

  const extract =
    ai.extract && typeof ai.extract === 'object'
      ? ai.extract
      : {};

  const before = JSON.stringify(order);
  let note = '';

  // Gemini may only select variants present in the real catalog.
  if (Array.isArray(extract.items) && extract.items.length) {
    const safeItems = [];

    for (const item of extract.items) {
      const hit = index.get(UP(item.variantSku));

      if (!hit) continue;

      const qty = Number.parseInt(item.qty, 10);

      if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
        continue;
      }

      const existing = safeItems.find(
        (entry) => UP(entry.variantSku) === UP(hit.v.variantSku)
      );

      if (existing) {
        existing.qty += qty;
      } else {
        safeItems.push({
          variantSku: hit.v.variantSku,
          qty,
        });
      }
    }

    if (safeItems.length) {
      order.items = safeItems;
    }
  }

  // Customer name.
  if (extract.name) {
    order.name = safeText(extract.name, 60);
  }

  // Customer phone validation.
  if (extract.phone) {
    const phone = normPhone(extract.phone);

    if (PHONE_RE.test(phone)) {
      order.phone = phone;
    } else {
      note =
        '\nমোবাইল নম্বর ১১ ডিজিটের হতে হবে, যেমন 01XXXXXXXXX।';
    }
  }

  // Address.
  if (extract.address) {
    order.address = safeText(extract.address, 250);
  }

  // Delivery zone.
  if (
    extract.zone === 'inside' ||
    extract.zone === 'outside'
  ) {
    order.zone = extract.zone;
  } else {
    const parsedZone = deliveryZone(text);

    if (parsedZone) {
      order.zone = parsedZone;
    }
  }

  session.awaitingConfirm = false;

  const reply = safeText(ai.reply, 900);

  // Explicit human handover only.
  if (ai.intent === 'handover') {
    const explicitHumanRequest =
      /(মানুষের সাথে|প্রতিনিধি|এজেন্ট|কাস্টমার কেয়ার|human|agent|customer care|talk to (a )?person|speak to (a )?human)/i.test(
        String(text)
      );

    if (explicitHumanRequest) {
      session.handover = {
        on: true,
        at: Date.now(),
      };

      return {
        text: reply || T.handover,
        qr: [],
      };
    }
  }

  // ------------------------------------------------
  // PRODUCT SEARCH
  // ------------------------------------------------

  const searchInput =
    ai.search && typeof ai.search === 'object'
      ? ai.search
      : {};

  const criteria = {
    keywords: (
      Array.isArray(searchInput.keywords)
        ? searchInput.keywords
        : []
    )
      .map((keyword) => safeText(keyword, 60))
      .filter(Boolean)
      .slice(0, 8),

    minPrice: num(searchInput.minPrice),
    maxPrice: num(searchInput.maxPrice),

    sort: ['price_low', 'price_high'].includes(searchInput.sort)
      ? searchInput.sort
      : 'best',
  };

  if (ai.intent === 'search') {
    tr.begin('search');

    let found = cat.search(products, criteria, 6);
    let lead = reply || 'এগুলো দেখতে পারেন 👇';

    if (!found.length) {
      found = cat.search(
        products,
        {
          keywords: criteria.keywords,
          sort: 'price_low',
        },
        3
      );

      if (found.length) {
        lead =
          'ঠিক ওই রেঞ্জে মিলছে না 😕 তবে কাছাকাছি কয়েকটি দেখুন 👇';
      } else {
        tr.end('search');

        return {
          text: T.noStock,
          qr: NO_STOCK_QR,
          cards: [],
        };
      }
    }

    tr.end('search');

    session.lastShownProducts = found
      .map((product) => ({
        sku: String(product.sku || ''),
        name: String(product.name || product.title || ''),
      }))
      .filter((item) => item.sku);

    return {
      text: lead,
      qr: qrMain,
      cards: found.map(cat.toCard),
    };
  }
    // ------------------------------------------------
  // COMPLETE ORDER INFORMATION
  // ------------------------------------------------

  const ordering =
    order.items.length > 0 ||
    ai.intent === 'order' ||
    orderRequest;

  const missing = missingOf(order);

  if (ordering && missing.length) {
    const nextMissing = missing[0];

    return {
      text:
        (reply || T.ask[nextMissing]) +
        note,
      qr: nextMissing === 'zone' ? DELIVERY_QR : ORDER_QR,
    };
  }

  if (ordering) {
    // Refresh all order products before showing total.
    await freshenIndex(order, index);

    const priced = priceOrder(order, index);

    if (priced.problems.length || !priced.lines.length) {
      session.awaitingConfirm = false;

      return {
        text:
          'দুঃখিত, অর্ডারটি যাচাই করতে সমস্যা হয়েছে:\n' +
          priced.problems.join('\n') +
          '\n\nদয়া করে তথ্য ঠিক করুন।',
        qr: ORDER_QR,
      };
    }

    session.awaitingConfirm = true;

    return {
      text: summaryText(order, priced),
      qr: CONFIRM_QR,
    };
  }

  return {
    text: reply || 'আর কিছু জানতে চান?',
    qr: qrMain,
  };
}

// --------------------------------------------------
// MESSENGER DELIVERY
// --------------------------------------------------

async function deliver(cfg, psid, pageId, result, dry, out) {
  out.reply = result.text;
  out.quickReplies = result.qr || [];
  out.cards = result.cards || [];
  out.orderId = result.orderId || null;

  if (dry) return;

  const mark = () => {
    recentBot.set(`${pageId}_${psid}`, Date.now());

    if (recentBot.size > 5000) {
      const firstKey = recentBot.keys().next().value;
      if (firstKey) recentBot.delete(firstKey);
    }
  };

  if (out.cards.length) {
    await fb.sendMessage(
      cfg.accessToken,
      psid,
      result.text
    );

    mark();

    await fb.sendCarousel(
      cfg.accessToken,
      psid,
      out.cards,
      out.quickReplies
    );

    mark();
    return;
  }

  await fb.sendMessage(
    cfg.accessToken,
    psid,
    result.text,
    out.quickReplies
  );

  mark();
}

// --------------------------------------------------
// INCOMING MESSAGE HANDLER
// --------------------------------------------------

async function handleIncoming(event) {
  const {
    pageId,
    psid,
    text = '',
    payload = '',
    mid,
    images = [],
    dry = false,
  } = event || {};

  if (!pageId || !psid) {
    throw new Error('Facebook Page ID এবং Customer PSID প্রয়োজন।');
  }

  if (mid && isDup(mid)) {
    return null;
  }

  const tr = trace.start({
    pageId,
    psid,
    text: text || payload,
  });

  const out = {
    reply: '',
    quickReplies: [],
    cards: [],
    orderId: null,
  };

  let cfg = null;
  let session = null;
  let successfullyHandled = false;

  try {
    tr.begin('webhook');
    tr.end('webhook');

    // ----------------------------------------------
    // PAGE CONFIG
    // ----------------------------------------------

    tr.begin('load_page');

    cfg = event.cfg || await getPageConfig(pageId);

    if (!cfg || cfg.active === false || !cfg.accessToken) {
      tr.end('load_page', false);
      return null;
    }

    // ----------------------------------------------
    // LOAD SESSION
    // ----------------------------------------------

    session = await loadSession(pageId, psid);

    if (!session.order || typeof session.order !== 'object') {
      session.order = blankOrder();
    }

    if (!Array.isArray(session.order.items)) {
      session.order.items = [];
    }

    if (!session.handover) {
      session.handover = {
        on: false,
        at: 0,
      };
    }

    // Old transcript is not used.
    delete session.history;

    tr.end('load_page');

    // ----------------------------------------------
    // HUMAN HANDOVER
    // ----------------------------------------------

if (
  session.handover.on &&
  !isOrderStatusQuery(text) &&
  payload !== 'MORE_ORDERS'
) {

      const handoverAt = Number(session.handover.at || 0);

      if (
        handoverAt &&
        Date.now() - handoverAt < HANDOVER_MS
      ) {
        if (dry) {
          out.reply = '(handover চালু: বট চুপ আছে। Reset দিন)';
          return out;
        }

        // Message is intentionally not answered while agent owns chat.
        successfullyHandled = true;
        return null;
      }

      session.handover = {
        on: false,
        at: 0,
      };

      await saveSession(pageId, psid, session);
    }

    // ----------------------------------------------
    // PRODUCT CACHE
    // ----------------------------------------------

    tr.begin('cache');

    const active =
      !!session.lastActive &&
      Date.now() - session.lastActive < SESSION_MS;

    await ensureFresh({
      sessionActive: active,
    });

    delete session.history;

    session.lastActive = Date.now();

    tr.end('cache');

    // ----------------------------------------------
    // TYPING INDICATOR
    // ----------------------------------------------

    tr.begin('typing_on');

    if (!dry) {
      await fb
        .sendAction(cfg.accessToken, psid, 'typing_on')
        .catch(() => {});
    }

    tr.end('typing_on');

    // ----------------------------------------------
    // DECISION
    // ----------------------------------------------

    tr.begin('gemini');

    const result = await decide({
      cfg,
      session,
      psid,
      pageId,
      text,
      payload,
      images,
      dry,
      tr,
    });

    tr.end('gemini');

    // ----------------------------------------------
    // SAVE SESSION
    // ----------------------------------------------

    delete session.history;

    await saveSession(pageId, psid, session);

    // ----------------------------------------------
    // SEND RESPONSE
    // ----------------------------------------------

    tr.begin('reply');

    await deliver(
      cfg,
      psid,
      pageId,
      result,
      dry,
      out
    );

    out.orderId = result.orderId || null;

    tr.end('reply');

    successfullyHandled = true;

    return out;

  } catch (error) {
    console.error('[bot] Incoming message failed:', error);

    tr.fail(error);

    if (
      error.code === 190 &&
      !dry &&
      pageId
    ) {
      markTokenInvalid(pageId).catch(() => {});
    }

    // Do not swallow a failed message as successfully processed.
    if (cfg && !dry) {
      try {
        await deliver(
          cfg,
          psid,
          pageId,
          {
            text: T.fallback,
            qr: [
              {
                title: '👨‍💼 প্রতিনিধির সাথে কথা',
                payload: 'Q_HUMAN',
              },
            ],
          },
          false,
          out
        );
      } catch (sendError) {
        console.error(
          '[bot] Fallback message delivery failed:',
          sendError.message
        );
      }
    }

    // Return fallback for test mode.
    if (dry) {
      out.reply = T.fallback;
      out.quickReplies = [
        {
          title: '👨‍💼 প্রতিনিধির সাথে কথা',
          payload: 'Q_HUMAN',
        },
      ];
      return out;
    }

    return null;

  } finally {
    // Only mark a message duplicate after successful handling.
    if (successfullyHandled && mid) {
      rememberMessage(mid);
    }

    tr.begin('typing_off');

    if (!dry && cfg?.accessToken) {
      await fb
        .sendAction(cfg.accessToken, psid, 'typing_off')
        .catch(() => {});
    }

    tr.end('typing_off');
    tr.finish();
  }
}

// --------------------------------------------------
// HUMAN HANDOVER DETECTION
// --------------------------------------------------

async function markHandover(pageId, psid, echo = {}) {
  if (!pageId || !psid) return;

  // Ignore bot's own messages.
  if (echo.metadata === 'BOT') return;

  if (
    process.env.META_APP_ID &&
    String(echo.app_id) === String(process.env.META_APP_ID)
  ) {
    return;
  }

  // Ignore recent bot echo.
  if (
    Date.now() - (recentBot.get(`${pageId}_${psid}`) || 0) <
    6000
  ) {
    return;
  }

  const session = await loadSession(pageId, psid);

  delete session.history;

  session.handover = {
    on: true,
    at: Date.now(),
  };

  await saveSession(pageId, psid, session);
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  handleIncoming,
  markHandover,
};
