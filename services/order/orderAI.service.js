
'use strict';

/**
 * services/order/orderAI.service.js
 *
 * Nishat Fashion - Order AI
 *
 * Responsibilities:
 * - Extract customer order information
 * - Match products from supplied catalog
 * - Normalize Order JSON
 * - Verify variant SKU on server
 * - Verify stock and selling price
 * - Create order draft
 * - Save order to Firestore
 *
 * Gemini transport:
 * services/ai/gemini.service.js
 *
 * IMPORTANT:
 * - Never send private cost price to Gemini.
 * - Never trust AI-generated SKU or price.
 * - Always verify product variants on server.
 */

const gemini = require('../ai/gemini.service');

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const SOURCES = [
  'facebook',
  'whatsapp',
  'tiktok'
];

const SYSTEM_PROMPT = `
You are the order assistant of Nishat Fashion.

The customer may write in Bangla, Banglish or English.

Your task is to extract order information from the
customer's message and match products using only
the supplied product catalog.

Never invent products, SKUs, colors or sizes.

OUTPUT:
Return only one valid JSON object.

JSON SCHEMA:

{
  "isOrder": true,
  "customer": {
    "name": "",
    "phone": "",
    "address": "",
    "district": ""
  },
  "items": [
    {
      "variantSku": "",
      "productSku": "",
      "color": "",
      "size": "",
      "qty": 1
    }
  ],
  "unmatched": [],
  "missing": [],
  "note": ""
}

RULES:

1. Customer messages can be Bangla, Banglish or English.

2. Only match products from the supplied catalog.

3. Never invent product SKU or variant SKU.

4. Only use variants that are available in the catalog.

5. If a product cannot be matched, add its description
   to the unmatched array.

6. If color or size is missing, do not guess.

7. If variant SKU cannot be determined, keep
   variantSku empty.

8. If quantity is not mentioned, use 1.

9. Do not invent customer name, phone or address.

10. Extract Bangladeshi phone numbers accurately.

11. If customer is not placing an order,
    isOrder must be false and items must be empty.

12. Put missing customer/order information in missing.

13. Never calculate price or delivery charge.

14. Return valid JSON only.
`;

// --------------------------------------------------
// BASIC HELPERS
// --------------------------------------------------

function safeString(value) {
  if (value === null || value === undefined) {
    return '';
  }

  return String(value).trim();
}

function safeNumber(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : fallback;
}

function normalizeSKU(value) {
  return safeString(value).toUpperCase();
}

// --------------------------------------------------
// ORDER JSON VALIDATION
// --------------------------------------------------

function normalizeOrderAI(data) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data)
  ) {
    throw new Error('Invalid Order AI JSON object.');
  }

  let isOrder = data.isOrder;

  if (typeof isOrder === 'string') {
    isOrder = isOrder.toLowerCase() === 'true';
  }

  if (typeof isOrder !== 'boolean') {
    if (Array.isArray(data.items)) {
      isOrder = data.items.length > 0;
    } else {
      throw new Error('Order AI response missing isOrder.');
    }
  }

  if (!Array.isArray(data.items)) {
    if (isOrder === false) {
      data.items = [];
    } else {
      throw new Error('Order AI response items must be an array.');
    }
  }

  if (!Array.isArray(data.unmatched)) {
    data.unmatched = [];
  }

  if (!Array.isArray(data.missing)) {
    data.missing = [];
  }

  const customer =
    data.customer &&
    typeof data.customer === 'object' &&
    !Array.isArray(data.customer)
      ? data.customer
      : {};

  const items = data.items.map(item => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item)
    ) {
      return null;
    }

    const qty = Math.max(
      1,
      parseInt(item.qty, 10) || 1
    );

    return {
      variantSku: safeString(item.variantSku),
      productSku: safeString(item.productSku),
      color: safeString(item.color),
      size: safeString(item.size),
      qty
    };
  }).filter(Boolean);

  return {
    isOrder,

    customer: {
      name: safeString(customer.name),
      phone: safeString(customer.phone),
      address: safeString(customer.address),
      district: safeString(customer.district)
    },

    items,

    unmatched: data.unmatched
      .map(safeString)
      .filter(Boolean),

    missing: data.missing
      .map(safeString)
      .filter(Boolean),

    note: safeString(data.note)
  };
}

// --------------------------------------------------
// SAFE PRODUCT CATALOG
// --------------------------------------------------

function compactCatalog(products) {
  if (!Array.isArray(products)) {
    throw new Error('Products must be an array.');
  }

  return products.map(product => {
    const variants = Array.isArray(product.variants)
      ? product.variants
      : [];

    return {
      sku: safeString(product.sku),

      name: safeString(
        product.name || product.title
      ),

      variants: variants
        .filter(variant => {
          return safeNumber(variant.stock) > 0;
        })
        .map(variant => ({
          variantSku: safeString(variant.variantSku),
          color: safeString(variant.color),
          size: safeString(variant.size),
          stock: safeNumber(variant.stock)
        }))
    };
  });
}

// --------------------------------------------------
// GEMINI ORDER REQUEST
// --------------------------------------------------

async function callGemini(
  parts,
  systemText = SYSTEM_PROMPT,
  options = {}
) {
  const result = await gemini.generateJSON(
    parts,
    systemText,
    options
  );

  const json = normalizeOrderAI(result.json);

  return {
    json,

    model: result.model,

    attempts: result.attempts,

    finishReason: result.finishReason
  };
}

// --------------------------------------------------
// PROCESS ORDER
// --------------------------------------------------

async function processOrder({
  source,
  text = '',
  images = [],
  products = [],
  deliveryCharge = 0
} = {}) {
  // ----------------------------------------------
  // INPUT VALIDATION
  // ----------------------------------------------

  if (!SOURCES.includes(source)) {
    throw new Error(
      `Invalid source. Allowed: ${SOURCES.join(', ')}`
    );
  }

  if (typeof text !== 'string') {
    throw new Error('Customer text must be a string.');
  }

  if (!Array.isArray(images)) {
    throw new Error('Images must be an array.');
  }

  if (!Array.isArray(products)) {
    throw new Error('Products must be an array.');
  }

  if (!text.trim() && images.length === 0) {
    throw new Error('Customer text or image is required.');
  }

  // ----------------------------------------------
  // SAFE CATALOG
  // ----------------------------------------------

  const catalog = compactCatalog(products);

  // ----------------------------------------------
  // BUILD GEMINI INPUT
  // ----------------------------------------------

  const parts = [
    {
      text:
        `SOURCE: ${source}\n\n` +
        `PRODUCT CATALOG:\n` +
        `${JSON.stringify(catalog)}\n\n` +
        `CUSTOMER MESSAGE:\n${text}`
    },

    ...images.map(image => {
      if (
        !image ||
        !image.mimeType ||
        !image.data
      ) {
        throw new Error('Invalid customer image.');
      }

      return {
        inlineData: {
          mimeType: image.mimeType,
          data: image.data
        }
      };
    })
  ];

  // ----------------------------------------------
  // GEMINI
  // ----------------------------------------------

  const {
    json: ai,
    model,
    attempts,
    finishReason
  } = await callGemini(
    parts,
    SYSTEM_PROMPT
  );

  // ----------------------------------------------
  // SERVER-SIDE VARIANT INDEX
  // ----------------------------------------------

  const byVariant = new Map();

  for (const product of products) {
    const variants = Array.isArray(product.variants)
      ? product.variants
      : [];

    for (const variant of variants) {
      const sku = normalizeSKU(
        variant.variantSku
      );

      if (!sku) continue;

      // Duplicate SKU must not silently overwrite
      // an existing product variant.
      if (byVariant.has(sku)) {
        throw new Error(
          `Duplicate variant SKU detected: ${sku}`
        );
      }

      byVariant.set(sku, {
        product,
        variant
      });
    }
  }

  // ----------------------------------------------
  // VERIFY AI ITEMS
  // ----------------------------------------------

  const issues = [];

  const items = [];

  let subtotal = 0;

  for (const item of ai.items) {
    const variantSku = normalizeSKU(
      item.variantSku
    );

    if (!variantSku) {
      issues.push(
        `Variant SKU missing: ${item.productSku} ${item.color} ${item.size}`.trim()
      );

      continue;
    }

    const match = byVariant.get(variantSku);

    if (!match) {
      issues.push(
        `Variant not found: ${variantSku}`
      );

      continue;
    }

    const {
      product,
      variant
    } = match;

    // --------------------------------------------
    // SKU CROSS CHECK
    // --------------------------------------------

    const actualProductSku = normalizeSKU(
      product.sku
    );

    const requestedProductSku = normalizeSKU(
      item.productSku
    );

    if (
      requestedProductSku &&
      requestedProductSku !== actualProductSku
    ) {
      issues.push(
        `Product SKU mismatch: ${variantSku}`
      );

      continue;
    }

    // --------------------------------------------
    // COLOR / SIZE CROSS CHECK
    // --------------------------------------------

    const actualColor = safeString(
      variant.color
    );

    const actualSize = safeString(
      variant.size
    );

    if (
      item.color &&
      actualColor &&
      item.color.toLowerCase() !== actualColor.toLowerCase()
    ) {
      issues.push(
        `Color mismatch: ${variantSku}`
      );

      continue;
    }

    if (
      item.size &&
      actualSize &&
      item.size.toLowerCase() !== actualSize.toLowerCase()
    ) {
      issues.push(
        `Size mismatch: ${variantSku}`
      );

      continue;
    }

    // --------------------------------------------
    // QUANTITY
    // --------------------------------------------

    const qty = Math.max(
      1,
      parseInt(item.qty, 10) || 1
    );

    // --------------------------------------------
    // STOCK
    // --------------------------------------------

    const stock = safeNumber(
      variant.stock,
      0
    );

    if (stock < qty) {
      issues.push(
        `${variantSku}: insufficient stock. Available ${stock}, requested ${qty}.`
      );
    }

    // --------------------------------------------
    // SELLING PRICE
    // --------------------------------------------

    // Price always comes from server catalog.
    // Gemini is never trusted for price.

    const rawPrice =
      variant.sellingPrice ??
      product.sellingPrice;

    const price = Number(rawPrice);

    if (
      rawPrice === null ||
      rawPrice === undefined ||
      !Number.isFinite(price) ||
      price < 0
    ) {
      issues.push(
        `Invalid selling price: ${variantSku}`
      );

      continue;
    }

    // --------------------------------------------
    // ORDER ITEM
    // --------------------------------------------

    const lineTotal = price * qty;

    subtotal += lineTotal;

    items.push({
      productSku: safeString(product.sku),

      variantId: safeString(variant.variantId),

      variantSku: safeString(variant.variantSku),

      name: safeString(
        product.name || product.title
      ),

      color: actualColor,

      size: actualSize,

      qty,

      price,

      lineTotal
    });
  }

  // ----------------------------------------------
  // AI UNMATCHED / MISSING
  // ----------------------------------------------

  for (const unmatched of ai.unmatched) {
    issues.push(
      `Catalog item unmatched: ${unmatched}`
    );
  }

  for (const missing of ai.missing) {
    issues.push(
      `Missing information: ${missing}`
    );
  }

  // ----------------------------------------------
  // DELIVERY CHARGE
  // ----------------------------------------------

  const charge = Math.max(
    0,
    safeNumber(deliveryCharge)
  );

  // ----------------------------------------------
  // DRAFT ORDER
  // ----------------------------------------------

  return {
    source,

    isOrder: ai.isOrder,

    customer: ai.customer,

    items,

    subtotal,

    deliveryCharge: charge,

    total: subtotal + charge,

    note: ai.note,

    issues,

    needsReview: issues.length > 0,

    status: 'pending',

    aiModel: model,

    aiAttempts: attempts,

    aiFinishReason: finishReason,

    createdAt: new Date().toISOString()
  };
}

// --------------------------------------------------
// SAVE ORDER
// --------------------------------------------------

async function saveOrder(db, draft) {
  if (
    !db ||
    typeof db.collection !== 'function'
  ) {
    throw new Error('Valid Firestore database is required.');
  }

  if (
    !draft ||
    typeof draft !== 'object' ||
    Array.isArray(draft)
  ) {
    throw new Error('Valid order draft is required.');
  }

  const ref = await db
    .collection('orders')
    .add(draft);

  return ref.id;
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  processOrder,
  saveOrder,

  callGemini,

  loadModels: gemini.loadModels,

  validateApiKeys: gemini.validateApiKeys,

  getPreferredModels: gemini.getPreferredModels,

  SOURCES
};
