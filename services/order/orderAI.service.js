/**
 * services/order/orderAI.service.js
 *
 * Facebook / WhatsApp / TikTok theke asha order message (text ba screenshot)
 * Gemini diye pura process kore: parse -> product match -> stock/price check -> draft order.
 *
 * .env:
 *   GEMINI_API_KEYS=key1,key2,key3
 *   (GEMINI_MODEL lagbe na - sob model auto try hobe)
 *
 * Node 18+ (global fetch) lagbe.
 */

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_TTL = 60 * 60 * 1000; // model list 1 ghonta cache
const COOLDOWN = 60 * 1000; // fail kora model+key 1 minute skip
const MAX_ATTEMPTS = 15;
const SKIP_MODELS = /embed|aqa|imagen|tts|image|live|audio|robotics|computer-use|veo|learnlm|gemma/i;

const SOURCES = ['facebook', 'whatsapp', 'tiktok'];

let modelCache = { list: [], at: 0 };
let keyCursor = 0;
const cooldown = new Map(); // "model|keyIndex" -> time

// ---------- keys & models ----------

function getKeys() {
  return (process.env.GEMINI_API_KEYS || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

function modelRank(name) {
  let r = /flash-lite/.test(name) ? 1 : /flash/.test(name) ? 0 : 2;
  if (/preview|exp/.test(name)) r += 3; // stable model age
  return r;
}

async function loadModels(keys) {
  if (modelCache.list.length && Date.now() - modelCache.at < MODEL_TTL) {
    return modelCache.list;
  }
  for (const key of keys) {
    try {
      const res = await fetch(`${BASE}/models?pageSize=200&key=${key}`, {
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const list = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace('models/', ''))
        .filter((n) => /^gemini/i.test(n) && !SKIP_MODELS.test(n))
        .sort((a, b) => modelRank(a) - modelRank(b) || b.localeCompare(a));
      if (list.length) {
        modelCache = { list, at: Date.now() };
        return list;
      }
    } catch (_) {
      /* next key */
    }
  }
  return modelCache.list; // purano cache thakle seta
}

// ---------- Gemini call (auto model + key rotation) ----------

async function callGemini(parts, systemText, { timeoutMs = 30000, maxAttempts = MAX_ATTEMPTS } = {}) {
  const keys = getKeys();
  if (!keys.length) throw new Error('GEMINI_API_KEYS .env te nai');

  const models = await loadModels(keys);
  if (!models.length) throw new Error('Kono Gemini model paoa jayni');

  const errors = [];
  let attempts = 0;

  for (const model of models) {
    for (let i = 0; i < keys.length; i++) {
      if (attempts >= maxAttempts) break;
      const ki = (keyCursor + i) % keys.length;
      const cdKey = `${model}|${ki}`;
      if (Date.now() - (cooldown.get(cdKey) || 0) < COOLDOWN) continue;

      attempts++;
      try {
        const res = await fetch(
          `${BASE}/models/${model}:generateContent?key=${keys[ki]}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemText }] },
              contents: [{ role: 'user', parts }],
              generationConfig: {
                temperature: 0.1,
                responseMimeType: 'application/json',
              },
            }),
          }
        );

        if (!res.ok) {
          cooldown.set(cdKey, Date.now());
          errors.push(`${model}#${ki}: ${res.status}`);
          continue;
        }

        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        const json = JSON.parse(text.replace(/```json|```/g, '').trim());
        keyCursor = (ki + 1) % keys.length; // porer bar porer key theke
        return { json, model };
      } catch (err) {
        cooldown.set(cdKey, Date.now());
        errors.push(`${model}#${ki}: ${err.message}`);
      }
    }
    if (attempts >= maxAttempts) break;
  }
  throw new Error('Sob Gemini model/key fail: ' + errors.join(' | '));
}

// ---------- prompt ----------

const SYSTEM_PROMPT = `Tumi Nishat Fashion-er order taker.
Customer-er message Bangla, Banglish ba English hote pare. Message theke order ber koro.
Shudhu nicher catalog theke product match korbe. Catalog-e na thakle item "unmatched" e rakho, nijer theke kichu baniyo na.
Output shudhu JSON, ei format-e:
{
  "isOrder": true/false,
  "customer": { "name": "", "phone": "", "address": "", "district": "" },
  "items": [ { "variantSku": "", "productSku": "", "color": "", "size": "", "qty": 1 } ],
  "unmatched": [ "customer ja chaise kintu catalog-e pawa jayni" ],
  "note": "",
  "missing": [ "name" | "phone" | "address" | "size" | "color" ... ]
}
Rules: qty na bolle 1. Phone Bangladeshi format (01XXXXXXXXX). Size/color na bolle variantSku khali rekho ar "missing" e likho.`;

// buy price ba private kichu Gemini-te jabe na
function compactCatalog(products) {
  return products.map((p) => ({
    sku: p.sku,
    name: p.name || p.title,
    variants: (p.variants || [])
      .filter((v) => (v.stock ?? 0) > 0)
      .map((v) => ({ vs: v.variantSku, c: v.color, s: v.size })),
  }));
}

// ---------- main ----------

/**
 * @param {object}   opts
 * @param {string}   opts.source    'facebook' | 'whatsapp' | 'tiktok'
 * @param {string}   [opts.text]    customer-er message / chat paste
 * @param {Array}    [opts.images]  [{ mimeType:'image/jpeg', data:'<base64>' }] screenshot
 * @param {Array}    opts.products  Firestore product docs (variants shoho)
 * @param {number}   [opts.deliveryCharge=0]
 * @returns draft order (save kora hoyni)
 */
async function processOrder({ source, text = '', images = [], products, deliveryCharge = 0 }) {
  if (!SOURCES.includes(source)) throw new Error(`source hobe: ${SOURCES.join('/')}`);
  if (!text && !images.length) throw new Error('text ba image dite hobe');

  const parts = [
    { text: `Source: ${source}\n\nCATALOG:\n${JSON.stringify(compactCatalog(products))}\n\nCUSTOMER MESSAGE:\n${text}` },
    ...images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
  ];

  const { json: ai, model } = await callGemini(parts, SYSTEM_PROMPT);

  // variant index (server-side verify, Gemini-r upor vorosha na kore)
  const byVariant = new Map();
  for (const p of products) {
    for (const v of p.variants || []) {
      byVariant.set(String(v.variantSku || '').toUpperCase(), { p, v });
    }
  }

  const issues = [];
  let subtotal = 0;
  const items = [];

  for (const it of ai.items || []) {
    const hit = byVariant.get(String(it.variantSku || '').toUpperCase());
    if (!hit) {
      issues.push(`Variant paoa jayni: ${it.productSku || ''} ${it.color || ''} ${it.size || ''}`.trim());
      continue;
    }
    const { p, v } = hit;
    const qty = Math.max(1, parseInt(it.qty, 10) || 1);
    if ((v.stock ?? 0) < qty) {
      issues.push(`${v.variantSku}: stock kom (ache ${v.stock ?? 0}, chaise ${qty})`);
    }
    const price = v.sellingPrice ?? p.sellingPrice ?? 0;
    subtotal += price * qty;
    items.push({
      productSku: p.sku,
      variantId: v.variantId,
      variantSku: v.variantSku,
      name: p.name || p.title,
      color: v.color,
      size: v.size,
      qty,
      price,
      lineTotal: price * qty,
    });
  }

  for (const u of ai.unmatched || []) issues.push(`Catalog-e nai: ${u}`);
  for (const m of ai.missing || []) issues.push(`Missing: ${m}`);

  return {
    source,
    isOrder: !!ai.isOrder,
    customer: ai.customer || {},
    items,
    subtotal,
    deliveryCharge,
    total: subtotal + deliveryCharge,
    note: ai.note || '',
    issues,
    needsReview: issues.length > 0,
    status: 'pending',
    aiModel: model,
    createdAt: new Date().toISOString(),
  };
}

/** Draft order Firestore-e save (admin check route-e korbe) */
async function saveOrder(db, draft) {
  const ref = await db.collection('orders').add(draft);
  return ref.id;
}

module.exports = { processOrder, saveOrder, callGemini, SOURCES };
