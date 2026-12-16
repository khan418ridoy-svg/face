
'use strict';

/**
 * Facebook Messenger conversational bot.
 * Gemini customer-এর কথা বুঝবে এবং reply তৈরি করবে।
 * Product search, price, stock ও order calculation server-side হবে।
 */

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

const PHONE_RE = /^01[3-9]\d{8}$/;

// Handover duration .env থেকে নিয়ন্ত্রিত হবে।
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

// Main Quick Replies
const MAIN_QR = [
  { title: 'দাম', payload: 'Q_PRICE' },
  { title: 'অর্ডার করব', payload: 'Q_ORDER' },
  { title: 'ডেলিভারি চার্জ', payload: 'Q_DELIVERY' },
  { title: '👨‍💼 প্রতিনিধির সাথে কথা', payload: 'Q_HUMAN' },
];

// No Stock Quick Replies
const NO_STOCK_QR = [
  { title: '👖 Pant দেখান', payload: 'Q_PANT' },
  { title: '👨‍💼 প্রতিনিধির সাথে কথা', payload: 'Q_HUMAN' },
];

const QR_TEXT = {
  Q_PRICE: 'দাম কত?',
  Q_ORDER: 'আমি অর্ডার করতে চাই',
  Q_DELIVERY: 'ডেলিভারি চার্জ কত?',
  Q_PANT: 'Pant দেখান',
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

const SYSTEM = `Tumi "Nishat Fashion"-er Messenger-e ekjon smart, modern sales assistant (personal shopper-er moto).
Style: shohoj Bangla (customer Banglish/English likhle sei bhashar mix), choto (max 3 line), warm, confident. Dorkare 1-2 ta emoji. ** ba markdown byabohar korbe na.

Shudhu CATALOG-er tothyo bolbe (dam, size, color, stock, product code=sku).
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
- Customer product khujle ba bajet bolle intent "search" dao ar "search" bhoro.
  keywords-e English ar Bangla duto-i dao.
  "1200 er vitor" = maxPrice 1200.
  "1000 theke 2000" = minPrice 1000, maxPrice 2000.
- Product card gulo system nijei niche dekhabe.
  Reply-te product-er list likhbe na.
- Customer product code/SKU likhle sei product-e milao.
- Size/color na bujhle jiggesh koro.
- Order korte chaile ORDER_STATE-er MISSING field gulo ek ek kore jiggesh koro.
- Customer ja bole ni tai baniye likhbe na.
- items: customer ei porjonto ja ja chaise tar PURO list.
- variantSku shudhu CATALOG-er "vs" theke.
- zone: ঢাকার ভেতরে হলে "inside", বাইরে হলে "outside"।
- Customer manush-er sathe kotha bolte chaile intent "handover".
- Delivery charge: ঢাকার ভেতরে \${DELIVERY.inside} টাকা, ঢাকার বাইরে \${DELIVERY.outside} টাকা। এই প্রশ্নে সরাসরি উত্তর দেবে, কখনো handover intent দেবে না।
- Customer আগে দেখানো একটিমাত্র product-এর পর order korte chai বললে সেই product-টাই বুঝবে; আবার product-এর নাম জিজ্ঞেস করবে না।
- extract/search-er field-e shudhu customer ja bolechhe tai; na bolle khali/null.
`;

const recentBot = new Map();
const seen = new Map();

function isDup(mid) {
  const now = Date.now();

  for (const [key, time] of seen) {
    if (now - time > 600000) seen.delete(key);
  }

  if (seen.has(mid)) return true;

  seen.set(mid, now);
  return false;
}

const UP = (s) => String(s || '').toUpperCase();

const num = (v) =>
  v === null ||
  v === undefined ||
  v === '' ||
  !Number.isFinite(Number(v))
    ? null
    : Number(v);

const normPhone = (s = '') =>
  String(s)
    .replace(/[০-৯]/g, (d) => '০১২৩৪৫৬৭৮৯'.indexOf(d))
    .replace(/[^\d+]/g, '')
    .replace(/^\+?88/, '');

const missingOf = (o) =>
  [
    !o.items.length && 'items',
    !o.name && 'name',
    !o.phone && 'phone',
    !o.address && 'address',
    !o.zone && 'zone',
  ].filter(Boolean);

const labelOf = (v) =>
  ([v.color, v.size].filter(Boolean).join(' · ') || String(v.variantSku))
    .slice(0, 20);

function buildIndex(products) {
  const map = new Map();

  for (const product of products) {
    for (const variant of product.variants || []) {
      map.set(UP(variant.variantSku), {
        p: product,
        v: variant,
      });
    }
  }

  return map;
}

function priceOrder(o, index) {
  const lines = [];
  const problems = [];
  let subtotal = 0;

  for (const item of o.items) {
    const hit = index.get(UP(item.variantSku));

    if (!hit) {
      problems.push(\`\${item.variantSku} পাওয়া যায়নি\`);
      continue;
    }

    const { p, v } = hit;
    const price = cat.priceOf(p, v);

    if ((v.stock ?? 0) < item.qty) {
      problems.push(
        \`\${p.name || p.title} (\${labelOf(v)}) স্টকে আছে \${v.stock ?? 0}টি\`
      );
    }

    lines.push({
      productSku: p.sku,
      variantId: v.variantId || '',
      variantSku: v.variantSku,
      name: p.name || p.title,
      color: v.color || '',
      size: v.size || '',
      qty: item.qty,
      price,
      lineTotal: price * item.qty,
    });

    subtotal += price * item.qty;
  }

  const delivery =
    o.zone === 'inside' ? DELIVERY.inside : DELIVERY.outside;

  return {
    lines,
    problems,
    subtotal,
    delivery,
    total: subtotal + delivery,
  };
}

function summaryText(o, priced) {
  const lines = priced.lines.map(
    (line, i) =>
      \`\${i + 1}) \${line.name}\${
        line.color || line.size
          ? \` (\${[line.color, line.size].filter(Boolean).join('/')})\`
          : ''
      } x\${line.qty} = \${line.lineTotal}৳\`
  );

  return [
    '🧾 আপনার অর্ডার:',
    ...lines,
    '',
    \`সাবটোটাল: \${priced.subtotal}৳\`,
    \`ডেলিভারি চার্জ: \${priced.delivery}৳\`,
    \`মোট: \${priced.total}৳\`,
    '',
    \`নাম: \${o.name}\`,
    \`ফোন: \${o.phone}\`,
    \`ঠিকানা: \${o.address}\`,
    '',
    'সব ঠিক থাকলে কনফার্ম করুন 👇',
  ].join('\\n');
}

const makeOrderId = () =>
  \`NF\${new Date()
    .toISOString()
    .slice(2, 10)
    .replace(/-/g, '')}-\${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}\`;

function nextStep(session, index, lead) {
  const o = session.order;
  const missing = missingOf(o);

  if (missing.length) {
    return {
      text: \`\${lead}\\n\${T.ask[missing[0]]}\`,
      qr: ORDER_QR,
    };
  }

  const priced = priceOrder(o, index);

  if (priced.problems.length) {
    return {
      text:
        'দুঃখিত: ' +
        priced.problems.join(', ') +
        '। কী পরিবর্তন করতে চান?',
      qr: ORDER_QR,
    };
  }

  session.awaitingConfirm = true;

  return {
    text: summaryText(o, priced),
    qr: CONFIRM_QR,
  };
}

function addVariant(session, p, v) {
  const o = session.order;
  const existing = o.items.find(
    (item) => UP(item.variantSku) === UP(v.variantSku)
  );

  if (existing) {
    existing.qty = Math.min(existing.qty + 1, 10);
  } else {
    o.items.push({ variantSku: v.variantSku, qty: 1 });
  }

  session.lastSelectedProduct = {
    sku: p.sku || '',
    name: p.name || p.title || '',
  };

  return \`✅ \${p.name || p.title} (\${labelOf(v)}) যোগ হয়েছে — \${cat.priceOf(p, v)}৳\`;
}

function variantPicker(p, variants) {
  const colors = [...new Set(
    variants.map((v) => String(v.color || '').trim()).filter(Boolean)
  )];

  if (colors.length > 1) {
    return {
      text: \`\${p.name || p.title} (কোড: \${p.sku}) — কোন রঙটি নিতে চান?\`,
      qr: colors.slice(0, 13).map((color) => {
        const first = variants.find((v) => String(v.color || '').trim() === color);
        return {
          title: color.slice(0, 20),
          payload: 'COLOR:' + encodeURIComponent(first.variantSku),
        };
      }),
    };
  }

  return {
    text: \`\${p.name || p.title} — কোন সাইজটি নিতে চান?\`,
    qr: variants.slice(0, 13).map((v) => ({
      title: String(v.size || labelOf(v)).slice(0, 20),
      payload: 'VAR:' + v.variantSku,
    })),
  };
}

function deliveryZone(text = '') {
  const value = String(text).toLowerCase();

  if (/(ঢাকার\s*(ভেতরে|ভিতরে)|ঢাকা\s*সিটির?\s*ভেতরে|inside\s*dhaka|dhaka\s*(city|inside))/i.test(value)) {
    return 'inside';
  }

  if (/(ঢাকার\s*বাইরে|ঢাকা\s*র? বাইরে|outside\s*dhaka|outside\s*of\s*dhaka)/i.test(value)) {
    return 'outside';
  }

  return '';
}

function isDeliveryQuestion(text = '') {
  return /(ডেলিভারি|delivery|shipping)\s*(চার্জ|খরচ|ফি|charge|cost|fee)?|(চার্জ|খরচ)\s*(কত|কতো|কী)/i.test(String(text));
}

function deliveryAnswer(zone) {
  const amount = zone === 'inside' ? DELIVERY.inside : DELIVERY.outside;
  const area = zone === 'inside' ? 'ঢাকার ভেতরে' : 'ঢাকার বাইরে';

  return {
    text: \`\${area} ডেলিভারি চার্জ \${amount} টাকা। 😊 আর কিছু জানতে চান?\`,
    qr: MAIN_QR,
  };
}

async function askGemini({ session, products, index, text, images }) {
  const o = session.order;

  const state = {
    items: o.items.map((item) => {
      const hit = index.get(UP(item.variantSku));

      return {
        variantSku: item.variantSku,
        name: hit?.p.name || hit?.p.title,
        color: hit?.v.color,
        size: hit?.v.size,
        qty: item.qty,
      };
    }),

    name: o.name,
    phone: o.phone,
    address: o.address,
    zone: o.zone,
  };

  const chat = session.history
    .slice(-8)
    .map(
      (h) =>
        \`\${h.role === 'user' ? 'Customer' : 'Bot'}: \${h.text}\`
    )
    .join('\\n');

  const prompt =
    \`CATALOG:\\n\${JSON.stringify(cat.compact(products))}\\n\\n\` +
    \`ORDER_STATE: \${JSON.stringify(state)}\\n\` +
    \`MISSING: \${JSON.stringify(missingOf(o))}\\n\\n\` +
    \`RECENT CHAT:\\n\${chat}\\n\\n\` +
    \`CUSTOMER: \${text || '(ছবি পাঠিয়েছে)'}\`;

  const parts = [
    { text: prompt },
    ...images.slice(0, 2).map((image) => ({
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

async function freshenIndex(o, index) {
  const ids = new Set();

  for (const item of o.items) {
    const hit = index.get(UP(item.variantSku));

    if (hit?.p.id) ids.add(hit.p.id);
  }

  for (const id of ids) {
    try {
      const snap = await db
        .collection(process.env.PRODUCTS_COLLECTION || 'products')
        .doc(id)
        .get();

      if (!snap.exists) continue;

      const product = {
        id,
        ...snap.data(),
      };

      for (const variant of product.variants || []) {
        index.set(UP(variant.variantSku), {
          p: product,
          v: variant,
        });
      }
    } catch (_) {
      // Cache ব্যবহার করা হবে।
    }
  }
}

async function confirmOrder({
  session,
  cfg,
  psid,
  pageId,
  index,
  dry,
  tr,
}) {
  const o = session.order;

  if (missingOf(o).length) {
    return {
      text: 'কিছু তথ্য এখনো বাকি আছে। ' + T.ask[missingOf(o)[0]],
      qr: ORDER_QR,
    };
  }

  await freshenIndex(o, index);

  const priced = priceOrder(o, index);

  if (priced.problems.length) {
    session.awaitingConfirm = false;

    return {
      text:
        'দুঃখিত: ' +
        priced.problems.join(', ') +
        '। কী পরিবর্তন করতে চান?',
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
      name: o.name,
      phone: o.phone,
      address: o.address,
      zone: o.zone,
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
      senderId: psid,
    },

    createdAt: new Date().toISOString(),
  };

  tr.begin('save');

  if (!dry) {
    await db.collection('orders').doc(orderId).set(draft);

    if (process.env.ADMIN_PSID) {
      fb.sendMessage(
        cfg.accessToken,
        process.env.ADMIN_PSID,
        \`🛒 নতুন অর্ডার \${orderId}\\n\${o.name} - \${o.phone}\\nমোট \${priced.total}৳\`
      ).catch(() => {});
    }
  }

  tr.end('save');

  session.order = blankOrder();
  session.awaitingConfirm = false;

  return {
    text:
      \`✅ আপনার অর্ডার কনফার্ম হয়েছে!\\n\` +
      \`অর্ডার আইডি: \${orderId}\\n\` +
      \`মোট: \${priced.total}৳\\n\` +
      \`আমরা শীঘ্রই যোগাযোগ করব। ধন্যবাদ 💚\` +
      (dry ? '\\n(টেস্ট মোড: অর্ডার সেভ হয়নি)' : ''),

    qr: [],
    orderId,
  };
}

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
}) {
  const o = session.order;

  const all = peekCollections();

  const allowed =
    cfg.mode === 'selected'
      ? all.filter((collection) =>
          (cfg.collectionIds || []).includes(String(collection.id))
        )
      : all;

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
    !allowed.some((collection) => collection.id === session.collectionId)
  ) {
    session.collectionId = null;
  }

  // Customer requests human agent.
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

  if (payload === 'ORDER_CANCEL') {
    session.order = blankOrder();
    session.awaitingConfirm = false;

    return {
      text: 'অর্ডার বাতিল করা হয়েছে। আর কিছু দেখতে চান?',
      qr: qrMain,
    };
  }

  if (payload === 'CONFIRM_NO') {
    session.awaitingConfirm = false;

    return {
      text:
        'ঠিক আছে 😊 কী পরিবর্তন করতে চান বলুন (প্রোডাক্ট, সাইজ, ঠিকানা ইত্যাদি)।',
      qr: ORDER_QR,
    };
  }

  if (payload.startsWith('COL:')) {
    const id = payload.slice(4);
    session.collectionId = id;

    const name =
      id === '*'
        ? 'সব'
        : allowed.find((collection) => collection.id === id)?.name || id;

    return {
      text: \`\${name} কালেকশন বেছে নিয়েছেন ✨ কী দেখতে চান?\`,
      qr: qrMain,
    };
  }

  // Delivery-charge replies must work even if the product cache is empty.
  if (QR_TEXT[payload]) text = QR_TEXT[payload];

  if (payload === 'DELIVERY:inside' || payload === 'DELIVERY:outside') {
    return deliveryAnswer(payload.endsWith('inside') ? 'inside' : 'outside');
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
      (!session.history.length || payload === 'GET_STARTED'))
  ) {
    return {
      text: T.welcome,

      qr: [
        ...allowed.slice(0, 11).map((collection) => ({
          title: collection.name,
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

  if (payload.startsWith('ORDER:')) {
    const sku = payload.slice(6);

    const p =
      products.find((product) => String(product.sku) === sku) ||
      peekProducts().find((product) => String(product.sku) === sku);

    if (!p) {
      return {
        text: T.noStock,
        qr: NO_STOCK_QR,
      };
    }

    const variants = (p.variants || []).filter(
      (variant) => (variant.stock ?? 0) > 0
    );

    if (!variants.length) {
      return {
        text: T.noStock,
        qr: NO_STOCK_QR,
      };
    }

    if (variants.length === 1) {
      for (const variant of variants) {
        index.set(UP(variant.variantSku), {
          p,
          v: variant,
        });
      }

      return nextStep(
        session,
        index,
        addVariant(session, p, variants[0])
      );
    }

    return variantPicker(p, variants);
  }

  if (payload.startsWith('COLOR:')) {
    let variantSku = '';

    try {
      variantSku = decodeURIComponent(payload.slice(6));
    } catch (_) {
      variantSku = payload.slice(6);
    }

    const selected =
      index.get(UP(variantSku)) ||
      buildIndex(peekProducts()).get(UP(variantSku));

    if (!selected) {
      return {
        text: T.noStock,
        qr: NO_STOCK_QR,
      };
    }

    const sameColor = (selected.p.variants || []).filter(
      (variant) =>
        (variant.stock ?? 0) > 0 &&
        String(variant.color || '').trim() ===
          String(selected.v.color || '').trim()
    );

    if (sameColor.length === 1) {
      index.set(UP(sameColor[0].variantSku), {
        p: selected.p,
        v: sameColor[0],
      });

      return nextStep(
        session,
        index,
        addVariant(session, selected.p, sameColor[0])
      );
    }

    return {
      text: \`\${selected.p.name || selected.p.title} — \${selected.v.color} রঙের কোন সাইজটি নিতে চান?\`,

      qr: sameColor.slice(0, 13).map((variant) => ({
        title: String(variant.size || labelOf(variant)).slice(0, 20),
        payload: 'VAR:' + variant.variantSku,
      })),
    };
  }

  if (payload.startsWith('VAR:')) {
    const sku = payload.slice(4);

    const hit =
      index.get(UP(sku)) ||
      buildIndex(peekProducts()).get(UP(sku));

    if (!hit) {
      return {
        text: T.noStock,
        qr: NO_STOCK_QR,
      };
    }

    index.set(UP(hit.v.variantSku), hit);

    return nextStep(
      session,
      index,
      addVariant(session, hit.p, hit.v)
    );
  }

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

  // Continue ordering from the most recently displayed product cards.
  const orderRequest =
    /(অর্ডার\s*(করতে|করব|দিতে)|নিতে\s*চাই|কিনতে\s*চাই|order\s*(korte|korbo|dibo)|buy\s*it)/i.test(
      String(text)
    );

  if (
    orderRequest &&
    !o.items.length &&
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
      ) || (shown.length === 1 ? shown[0] : null);

    if (!selected) {
      return {
        text: 'স্যার, আপনি কোন পণ্যটি নিতে চাচ্ছেন?',

        qr: shown.slice(0, 13).map((item) => ({
          title: String(item.name || item.sku).slice(0, 20),
          payload: 'ORDER:' + item.sku,
        })),
      };
    }

    const selectedProduct =
      products.find((p) => String(p.sku) === String(selected.sku)) ||
      peekProducts().find((p) => String(p.sku) === String(selected.sku));

    const available = (selectedProduct?.variants || []).filter(
      (variant) => (variant.stock ?? 0) > 0
    );

    if (selectedProduct && available.length === 1) {
      index.set(UP(available[0].variantSku), {
        p: selectedProduct,
        v: available[0],
      });

      return nextStep(
        session,
        index,
        addVariant(session, selectedProduct, available[0])
      );
    }

    if (selectedProduct && available.length > 1) {
      return variantPicker(selectedProduct, available);
    }
  }

  if (!text && !images.length) {
    return {
      text: 'মেসেজটি বুঝতে পারিনি 🙏 নিচের অপশন থেকে বেছে নিন।',
      qr: qrMain,
    };
  }

  const ai = await askGemini({
    session,
    products,
    index,
    text,
    images,
  });

  const ex = ai.extract || {};
  const before = JSON.stringify(o);

  let note = '';

  if (Array.isArray(ex.items) && ex.items.length) {
    const items = [];

    for (const item of ex.items) {
      const hit = index.get(UP(item.variantSku));

      if (hit) {
        items.push({
          variantSku: hit.v.variantSku,
          qty: Math.min(
            Math.max(parseInt(item.qty, 10) || 1, 1),
            10
          ),
        });
      }
    }

    if (items.length) {
      o.items = items;
    }
  }

  if (ex.name) {
    o.name = String(ex.name).trim().slice(0, 60);
  }

  if (ex.phone) {
    const phone = normPhone(ex.phone);

    if (PHONE_RE.test(phone)) {
      o.phone = phone;
    } else {
      note =
        '\n(মোবাইল নম্বর ১১ ডিজিটের হতে হবে, যেমন 01XXXXXXXXX)';
    }
  }

  if (ex.address) {
    o.address = String(ex.address).trim().slice(0, 200);
  }

  if (ex.zone === 'inside' || ex.zone === 'outside') {
    o.zone = ex.zone;
  }

  session.awaitingConfirm = false;

  const reply = String(ai.reply || '').trim().slice(0, 900);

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

  const sq = ai.search || {};

  const crit = {
    keywords: (
      Array.isArray(sq.keywords) ? sq.keywords : []
    ).slice(0, 8),

    minPrice: num(sq.minPrice),
    maxPrice: num(sq.maxPrice),

    sort: ['price_low', 'price_high'].includes(sq.sort)
      ? sq.sort
      : 'best',
  };

  if (ai.intent === 'search') {
    tr.begin('search');

    let found = cat.search(products, crit, 6);

    let lead = reply || 'এগুলো দেখতে পারেন 👇';

    if (!found.length) {
      found = cat.search(
        products,
        {
          keywords: crit.keywords,
          sort: 'price_low',
        },
        3
      );

      if (found.length) {
        lead = 'ঠিক ওই রেঞ্জে মিলছে না 😕 তবে কাছাকাছি কয়েকটি দেখুন 👇';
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
      .map((p) => ({
        sku: String(p.sku || ''),
        name: String(p.name || p.title || ''),
      }))
      .filter((p) => p.sku);

    return {
      text: lead,
      qr: qrMain,
      cards: found.map(cat.toCard),
    };
  }

  const ordering = o.items.length > 0 || ai.intent === 'order';
  const missing = missingOf(o);

  if (ordering && missing.length) {
    return {
      text: (reply || T.ask[missing[0]]) + note,
      qr: ORDER_QR,
    };
  }

  if (ordering) {
    const priced = priceOrder(o, index);

    if (priced.problems.length) {
      return {
        text:
          'দুঃখিত: ' +
          priced.problems.join(', ') +
          '। কী পরিবর্তন করতে চান?',
        qr: ORDER_QR,
      };
    }

    session.awaitingConfirm = true;

    return JSON.stringify(o) !== before
      ? {
          text: summaryText(o, priced),
          qr: CONFIRM_QR,
        }
      : {
          text: reply || 'অর্ডারটি কনফার্ম করবেন?',
          qr: CONFIRM_QR,
        };
  }

  return {
    text: reply || 'আর কিছু জানতে চান?',
    qr: qrMain,
  };
}

async function deliver(cfg, psid, pageId, result, dry, out) {
  out.reply = result.text;
  out.quickReplies = result.qr || [];
  out.cards = result.cards || [];

  if (dry) return;

  const mark = () =>
    recentBot.set(\`\${pageId}_\${psid}\`, Date.now());

  mark();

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
  } else {
    await fb.sendMessage(
      cfg.accessToken,
      psid,
      result.text,
      out.quickReplies
    );
  }
}

async function handleIncoming(ev) {
  const {
    pageId,
    psid,
    text = '',
    payload = '',
    mid,
    images = [],
    dry = false,
  } = ev;

  if (mid && isDup(mid)) return null;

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

  try {
    tr.begin('webhook');
    tr.end('webhook');

    tr.begin('load_page');

    cfg = ev.cfg || (await getPageConfig(pageId));

    if (!cfg || cfg.active === false) {
      tr.end('load_page', false);
      return null;
    }

    const session = await loadSession(pageId, psid);

    tr.end('load_page');

    // Handover চালু থাকলে নির্দিষ্ট Customer-এর জন্য AI pause থাকবে।
    if (session.handover.on) {
      const handoverAt = Number(session.handover.at || 0);

      if (
        handoverAt &&
        Date.now() - handoverAt < HANDOVER_MS
      ) {
        if (dry) {
          out.reply = '(handover চালু: বট চুপ আছে। Reset দিন)';
          return out;
        }

        return null;
      }

      // .env-এ নির্ধারিত সময় শেষ হলে AI আবার চালু হবে।
      session.handover = {
        on: false,
        at: 0,
      };

      await saveSession(pageId, psid, session);
    }

    tr.begin('cache');

    const active =
      !!session.lastActive &&
      Date.now() - session.lastActive < SESSION_MS;

    await ensureFresh({
      sessionActive: active,
    });

    if (!active) {
      session.history = [];
    }

    session.lastActive = Date.now();

    tr.end('cache');

    tr.begin('typing_on');

    if (!dry) {
      await fb
        .sendAction(cfg.accessToken, psid, 'typing_on')
        .catch(() => {});
    }

    tr.end('typing_on');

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

    session.history.push(
      {
        role: 'user',
        text: (text || payload).slice(0, 300),
      },
      {
        role: 'bot',
        text: result.text.slice(0, 300),
      }
    );

    session.history = session.history.slice(-12);

    await saveSession(pageId, psid, session);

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
  } catch (err) {
    console.error('[bot]', err.message);

    tr.fail(err);

    if (err.code === 190 && !dry && pageId) {
      markTokenInvalid(pageId).catch(() => {});
    }

    if (cfg) {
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
        dry,
        out
      ).catch(() => {});
    }
  } finally {
    tr.begin('typing_off');

    if (!dry && cfg?.accessToken) {
      await fb
        .sendAction(cfg.accessToken, psid, 'typing_off')
        .catch(() => {});
    }

    tr.end('typing_off');
    tr.finish();
  }

  return out;
}

// Page Inbox থেকে Agent reply দিলে AI ওই Customer-এর জন্য pause হবে।
async function markHandover(pageId, psid, echo = {}) {
  if (echo.metadata === 'BOT') return;

  if (
    process.env.META_APP_ID &&
    String(echo.app_id) === String(process.env.META_APP_ID)
  ) {
    return;
  }

  if (
    Date.now() - (recentBot.get(\`\${pageId}_\${psid}\`) || 0) <
    6000
  ) {
    return;
  }

  const session = await loadSession(pageId, psid);

  session.handover = {
    on: true,
    at: Date.now(),
  };

  await saveSession(pageId, psid, session);
}

module.exports = {
  handleIncoming,
  markHandover,
};
