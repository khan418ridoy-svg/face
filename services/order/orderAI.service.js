
/**
 * services/order/orderAI.service.js
 *
 * Nishat Fashion - Order AI
 *
 * FEATURES:
 * - GEMINI_MODEL first priority
 * - GEMINI_MODELS second priority
 * - Auto discover all available Gemini models
 * - Validate all API keys before use
 * - Skip invalid API keys
 * - API key rotation
 * - Retry next model on failure
 * - Continue until valid Order JSON
 * - Stop immediately after success
 * - Supports text and screenshots
 * - Never sends private product cost
 *
 * Node 18+
 *
 * .env:
 *
 * GEMINI_API_KEYS=key1,key2,key3
 * GEMINI_MODEL=gemini-3.5-flash-lite
 * GEMINI_MODELS=gemini-flash-lite-latest,gemini-3.8-flash
 */

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

const MODEL_TTL = 60 * 60 * 1000;
const KEY_TIMEOUT = 10000;
const MODEL_TIMEOUT = 15000;
const REQUEST_TIMEOUT = 30000;

const SOURCES = ['facebook', 'whatsapp', 'tiktok'];

const SKIP_MODELS =
  /embed|aqa|imagen|tts|image|live|audio|robotics|computer-use|veo|learnlm|gemma|transcribe/i;

let modelCache = {
  list: [],
  at: 0
};

let keyCursor = 0;

// --------------------------------------------------
// API KEYS
// --------------------------------------------------

function getKeys() {
  const configured =
    process.env.GEMINI_API_KEYS ||
    process.env.GEMINI_API_KEY ||
    '';

  return [
    ...new Set(
      configured
        .split(',')
        .map(key => key.trim())
        .filter(Boolean)
    )
  ];
}

// --------------------------------------------------
// MODEL PRIORITY
// --------------------------------------------------

function normalizeModel(name) {
  return String(name || '')
    .trim()
    .replace(/^models\//i, '');
}

function getPreferredModels() {
  const values = [
    process.env.GEMINI_MODEL || '',
    process.env.GEMINI_MODELS || ''
  ];

  return [
    ...new Set(
      values
        .flatMap(value => value.split(','))
        .map(normalizeModel)
        .filter(Boolean)
    )
  ];
}

function modelRank(name) {
  let rank = /flash-lite/i.test(name)
    ? 1
    : /flash/i.test(name)
      ? 0
      : 2;

  if (/preview|exp/i.test(name)) {
    rank += 3;
  }

  return rank;
}

// --------------------------------------------------
// ERROR HELPERS
// --------------------------------------------------

function isInvalidApiKey(status, body) {
  if (status !== 400 && status !== 403) {
    return false;
  }

  return /API_KEY_INVALID|API key not valid|API key is invalid/i.test(
    String(body || '')
  );
}

async function responseError(response) {
  const body = await response.text().catch(() => '');

  return {
    status: response.status,
    body: body.slice(0, 1200)
  };
}

// --------------------------------------------------
// VALIDATE API KEYS
// --------------------------------------------------

async function validateApiKeys(keys) {
  const validKeys = [];
  const invalidKeys = [];

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];

    try {
      const response = await fetch(
        `${BASE}/models?pageSize=1&key=${encodeURIComponent(key)}`,
        {
          signal: AbortSignal.timeout(KEY_TIMEOUT)
        }
      );

      if (response.ok) {
        validKeys.push(key);

        console.log(
          `[Order AI] API Key #${i + 1}: VALID`
        );

        continue;
      }

      const error = await responseError(response);

      if (isInvalidApiKey(error.status, error.body)) {
        invalidKeys.push(i + 1);

        console.error(
          `[Order AI] API Key #${i + 1}: INVALID - skipped`
        );

        continue;
      }

      // Other API errors do not automatically mean
      // the key itself is invalid.
      validKeys.push(key);

      console.warn(
        `[Order AI] API Key #${i + 1}: validation warning HTTP ${error.status}`
      );

    } catch (error) {
      // Network/timeout: keep key and let generation try it.
      validKeys.push(key);

      console.warn(
        `[Order AI] API Key #${i + 1}: validation unavailable - ${error.message}`
      );
    }
  }

  return {
    validKeys,
    invalidKeys
  };
}

// --------------------------------------------------
// FETCH MODELS
// --------------------------------------------------

async function fetchModelsForKey(key) {
  const models = [];
  let pageToken = '';

  for (let page = 0; page < 10; page++) {
    try {
      const params = new URLSearchParams({
        pageSize: '200',
        key
      });

      if (pageToken) {
        params.set('pageToken', pageToken);
      }

      const response = await fetch(
        `${BASE}/models?${params.toString()}`,
        {
          signal: AbortSignal.timeout(MODEL_TIMEOUT)
        }
      );

      if (!response.ok) {
        console.warn(
          `[Order AI] Model discovery HTTP ${response.status}`
        );

        break;
      }

      const data = await response.json();

      for (const model of data.models || []) {
        const name = normalizeModel(model.name);

        const methods =
          model.supportedGenerationMethods || [];

        if (!/^gemini/i.test(name)) continue;

        if (!methods.includes('generateContent')) continue;

        if (SKIP_MODELS.test(name)) continue;

        models.push(name);
      }

      pageToken = data.nextPageToken || '';

      if (!pageToken) break;

    } catch (error) {
      console.error(
        `[Order AI] Model discovery failed: ${error.message}`
      );

      break;
    }
  }

  return models;
}

// --------------------------------------------------
// LOAD ALL AVAILABLE MODELS
// --------------------------------------------------

async function loadModels(keys, forceRefresh = false) {
  if (
    !forceRefresh &&
    modelCache.list.length &&
    Date.now() - modelCache.at < MODEL_TTL
  ) {
    return modelCache.list;
  }

  const discovered = new Set();

  for (const key of keys) {
    const models = await fetchModelsForKey(key);

    for (const model of models) {
      discovered.add(model);
    }
  }

  const list = [...discovered].sort(
    (a, b) =>
      modelRank(a) - modelRank(b) ||
      b.localeCompare(a)
  );

  if (list.length) {
    modelCache = {
      list,
      at: Date.now()
    };

    console.log(
      `[Order AI] Discovered ${list.length} usable models`
    );

    return list;
  }

  return modelCache.list;
}

// --------------------------------------------------
// BUILD FINAL MODEL LIST
// --------------------------------------------------

function buildModelList(discovered) {
  const preferred = getPreferredModels();

  const models = [
    ...preferred,
    ...discovered
  ];

  return [
    ...new Set(
      models
        .map(normalizeModel)
        .filter(Boolean)
    )
  ];
}

// --------------------------------------------------
// JSON EXTRACTION
// --------------------------------------------------

function extractJSON(text) {
  if (!text || !String(text).trim()) {
    throw new Error('Empty Gemini response');
  }

  let cleaned = String(text)
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Try extracting JSON from surrounding text.
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');

  if (start === -1 || end <= start) {
    throw new Error('Valid JSON not found');
  }

  cleaned = cleaned.slice(start, end + 1);

  return JSON.parse(cleaned);
}

// --------------------------------------------------
// NORMALIZE ORDER JSON
// --------------------------------------------------

function normalizeOrderAI(data) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data)
  ) {
    throw new Error('Invalid JSON object');
  }

  let isOrder = data.isOrder;

  if (typeof isOrder === 'string') {
    isOrder = isOrder.toLowerCase() === 'true';
  }

  if (typeof isOrder !== 'boolean') {
    if (Array.isArray(data.items)) {
      isOrder = data.items.length > 0;
    } else {
      throw new Error('Missing isOrder field');
    }
  }

  if (!Array.isArray(data.items)) {
    if (isOrder === false) {
      data.items = [];
    } else {
      throw new Error('Invalid items array');
    }
  }

  // Optional arrays default to empty.
  if (!Array.isArray(data.unmatched)) {
    data.unmatched = [];
  }

  if (!Array.isArray(data.missing)) {
    data.missing = [];
  }

  if (
    !data.customer ||
    typeof data.customer !== 'object' ||
    Array.isArray(data.customer)
  ) {
    data.customer = {};
  }

  return {
    isOrder,
    customer: data.customer,
    items: data.items,
    unmatched: data.unmatched,
    missing: data.missing,
    note: typeof data.note === 'string'
      ? data.note
      : ''
  };
}

// --------------------------------------------------
// GEMINI GENERATION REQUEST
// --------------------------------------------------

async function requestGemini(
  model,
  key,
  parts,
  systemText,
  timeoutMs
) {
  const url =
    `${BASE}/models/${encodeURIComponent(model)}` +
    `:generateContent?key=${encodeURIComponent(key)}`;

  // Put instructions inside normal user content.
  // No systemInstruction dependency.
  // No responseMimeType dependency.
  const textParts = parts.filter(
    part => typeof part.text === 'string'
  );

  const imageParts = parts.filter(
    part => part.inlineData
  );

  const requestParts = [
    {
      text:
        `${systemText}\n\n` +
        'IMPORTANT: Return only a valid JSON object. ' +
        'Do not use Markdown fences.\n\n' +
        textParts.map(part => part.text).join('\n\n')
    },
    ...imageParts
  ];

  const response = await fetch(url, {
    method: 'POST',

    headers: {
      'Content-Type': 'application/json'
    },

    signal: AbortSignal.timeout(timeoutMs),

    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: requestParts
        }
      ],

      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 4096
      }
    })
  });

  if (!response.ok) {
    const error = await responseError(response);

    throw new Error(
      `HTTP ${error.status}: ${error.body}`
    );
  }

  const result = await response.json();

  const candidate = result?.candidates?.[0];

  if (!candidate) {
    const reason =
      result?.promptFeedback?.blockReason ||
      'No candidate returned';

    throw new Error(`Gemini response: ${reason}`);
  }

  if (
    candidate.finishReason === 'SAFETY' ||
    candidate.finishReason === 'RECITATION'
  ) {
    throw new Error(
      `Response blocked: ${candidate.finishReason}`
    );
  }

  const responseText = (
    candidate.content?.parts || []
  )
    .map(part => part.text || '')
    .join('')
    .trim();

  const parsed = extractJSON(responseText);

  const json = normalizeOrderAI(parsed);

  return {
    json,
    finishReason: candidate.finishReason || ''
  };
}

// --------------------------------------------------
// AUTO MODEL + KEY ROTATION
// --------------------------------------------------

async function callGemini(
  parts,
  systemText,
  {
    timeoutMs = REQUEST_TIMEOUT,
    forceRefresh = false
  } = {}
) {
  const keys = getKeys();

  if (!keys.length) {
    throw new Error(
      'GEMINI_API_KEYS .env te configure kora nei'
    );
  }

  // Validate all keys before model execution.
  const {
    validKeys,
    invalidKeys
  } = await validateApiKeys(keys);

  if (!validKeys.length) {
    throw new Error(
      'All Gemini API keys are invalid. ' +
      'Google AI Studio theke new API keys create korun.'
    );
  }

  if (invalidKeys.length) {
    console.warn(
      `[Order AI] Skipped invalid keys: ${invalidKeys.join(', ')}`
    );
  }

  const discovered = await loadModels(
    validKeys,
    forceRefresh
  );

  // Preferred ENV models always come first.
  // Even if a preferred model is no longer listed,
  // try it once before discovered models.
  const models = buildModelList(discovered);

  if (!models.length) {
    throw new Error(
      'No Gemini models available. Check API access.'
    );
  }

  const errors = [];

  let attempts = 0;

  for (const model of models) {
    for (let i = 0; i < validKeys.length; i++) {
      const keyIndex =
        (keyCursor + i) % validKeys.length;

      const key = validKeys[keyIndex];

      attempts++;

      try {
        console.log(
          `[Order AI] TRY ${attempts}: ${model} | Valid Key ${keyIndex + 1}`
        );

        const result = await requestGemini(
          model,
          key,
          parts,
          systemText,
          timeoutMs
        );

        // Rotate starting key for the next order.
        keyCursor = (keyIndex + 1) % validKeys.length;

        console.log(
          `[Order AI] SUCCESS: ${model} | Attempts: ${attempts}`
        );

        // Stop immediately after successful JSON.
        return {
          json: result.json,
          model,
          attempts,
          finishReason: result.finishReason
        };

      } catch (error) {
        const message =
          error.message || 'Unknown error';

        errors.push({
          model,
          key: keyIndex + 1,
          error: message
        });

        console.error(
          `[Order AI] FAILED: ${model} | Key #${keyIndex + 1} | ${message}`
        );
      }
    }
  }

  const summary = errors
    .slice(-60)
    .map(item =>
      `${item.model}#${item.key}: ${item.error}`
    )
    .join('\n');

  throw new Error(
    `All Gemini models failed.\n` +
    `Valid API keys: ${validKeys.length}/${keys.length}\n` +
    `Invalid API keys: ${invalidKeys.length}\n` +
    `Total attempts: ${attempts}\n\n` +
    summary
  );
}

// --------------------------------------------------
// ORDER SYSTEM PROMPT
// --------------------------------------------------

const SYSTEM_PROMPT = `
Tumi Nishat Fashion-er order taker.

Customer-er message Bangla, Banglish ba English hote pare.

Customer-er message theke order information ber koro.

Shudhu provided catalog theke product match korbe.
Catalog-e na thakle item unmatched e rakho.
Nijer theke product, SKU, color ba size baniyo na.

OUTPUT JSON:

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
  "note": "",
  "missing": []
}

RULES:

1. Qty na bolle 1.
2. Phone Bangladeshi format (01XXXXXXXXX).
3. Size/color na bolle variantSku khali rakho.
4. Missing information missing array-te likho.
5. Only available stock variants match korbe.
6. Product catalog-e na thakle unmatched e rakho.
7. Customer message-e order na thakle isOrder false.
8. Order na thakle items empty array hobe.
9. Customer-er information baniye likhbe na.
10. JSON chara additional text dibe na.
`;

// --------------------------------------------------
// SAFE PRODUCT CATALOG
// --------------------------------------------------

function compactCatalog(products) {
  return products.map(p => ({
    sku: p.sku || '',
    name: p.name || p.title || '',

    variants: (p.variants || [])
      .filter(v => Number(v.stock ?? 0) > 0)
      .map(v => ({
        vs: v.variantSku || '',
        c: v.color || '',
        s: v.size || ''
      }))
  }));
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
}) {
  if (!SOURCES.includes(source)) {
    throw new Error(
      `source hobe: ${SOURCES.join('/')}`
    );
  }

  if (!text.trim() && !images.length) {
    throw new Error('text ba image dite hobe');
  }

  if (!Array.isArray(products)) {
    throw new Error('products must be an array');
  }

  if (!Array.isArray(images)) {
    throw new Error('images must be an array');
  }

  const parts = [
    {
      text:
        `SOURCE: ${source}\n\n` +
        `CATALOG:\n` +
        JSON.stringify(compactCatalog(products)) +
        `\n\nCUSTOMER MESSAGE:\n${text}`
    },

    ...images.map(img => ({
      inlineData: {
        mimeType: img.mimeType,
        data: img.data
      }
    }))
  ];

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
  // SERVER-SIDE VARIANT VERIFICATION
  // ----------------------------------------------

  const byVariant = new Map();

  for (const p of products) {
    for (const v of p.variants || []) {
      const sku = String(v.variantSku || '')
        .trim()
        .toUpperCase();

      if (!sku) continue;

      byVariant.set(sku, { p, v });
    }
  }

  const issues = [];

  let subtotal = 0;

  const items = [];

  for (const it of ai.items || []) {
    const variantSku = String(it.variantSku || '')
      .trim()
      .toUpperCase();

    const hit = variantSku
      ? byVariant.get(variantSku)
      : null;

    if (!hit) {
      issues.push(
        `Variant paoa jayni: ${it.productSku || ''} ${it.color || ''} ${it.size || ''}`.trim()
      );

      continue;
    }

    const { p, v } = hit;

    const qty = Math.max(
      1,
      parseInt(it.qty, 10) || 1
    );

    const stock = Number(v.stock ?? 0);

    if (stock < qty) {
      issues.push(
        `${v.variantSku}: stock kom (ache ${stock}, chaise ${qty})`
      );
    }

    const price = Number(
      v.sellingPrice ?? p.sellingPrice ?? 0
    );

    if (!Number.isFinite(price) || price < 0) {
      issues.push(
        `Invalid selling price: ${v.variantSku}`
      );

      continue;
    }

    const lineTotal = price * qty;

    subtotal += lineTotal;

    items.push({
      productSku: p.sku,
      variantId: v.variantId,
      variantSku: v.variantSku,
      name: p.name || p.title,
      color: v.color,
      size: v.size,
      qty,
      price,
      lineTotal
    });
  }

  // ----------------------------------------------
  // ISSUES
  // ----------------------------------------------

  for (const unmatched of ai.unmatched || []) {
    issues.push(`Catalog-e nai: ${unmatched}`);
  }

  for (const missing of ai.missing || []) {
    issues.push(`Missing: ${missing}`);
  }

  const charge = Math.max(
    0,
    Number(deliveryCharge) || 0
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
  loadModels,
  validateApiKeys,
  getPreferredModels,
  SOURCES
};
