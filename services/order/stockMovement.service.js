
'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const db = require('../../config/firebase');

const FieldValue = admin.firestore.FieldValue;
const FieldPath = admin.firestore.FieldPath;

const PRODUCTS_COLLECTION =
  process.env.PRODUCTS_COLLECTION || 'products';

const ORDERS_COLLECTION =
  process.env.ORDERS_COLLECTION || 'orders';

const LOW_STOCK = Number(process.env.LOW_STOCK) || 5;

function safeId(value) {
  return crypto
    .createHash('sha256')
    .update(String(value))
    .digest('hex')
    .slice(0, 32);
}

function aggregateItems(items) {
  if (!Array.isArray(items) || !items.length) {
    throw new Error('অর্ডারে কোনো পণ্য নেই।');
  }

  const groups = new Map();

  for (const item of items) {
    const productId = String(item.productId || '').trim();
    const variantId = String(item.variantId || '').trim();
    const qty = Number(item.qty);

    if (!productId || !variantId) {
      throw new Error(
        'অর্ডারের Product ID অথবা Variant ID পাওয়া যায়নি।'
      );
    }

    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      throw new Error('অর্ডারের quantity সঠিক নয়।');
    }

    const key = `${productId}:${variantId}`;

    const current = groups.get(key) || {
      productId,
      variantId,
      qty: 0,
      productSku: String(item.productSku || ''),
      variantSku: String(item.variantSku || ''),
      productName: String(item.name || ''),
      color: String(item.color || ''),
      size: String(item.size || ''),
    };

    current.qty += qty;

    groups.set(key, current);
  }

  return [...groups.values()];
}

async function saveOrderWithStock(draft) {
  if (!draft || !draft.orderId) {
    throw new Error('Order ID প্রয়োজন।');
  }

  const orderId = String(draft.orderId);

  const orderRef = db
    .collection(ORDERS_COLLECTION)
    .doc(orderId);

  const indexRef = db
    .collection('admin_meta')
    .doc('product_index');

  const metaRef = db
    .collection('meta')
    .doc('products');

  const groups = aggregateItems(draft.items);

  const productIds = [
    ...new Set(groups.map((item) => item.productId)),
  ];

  const productRefs = productIds.map((id) =>
    db.collection(PRODUCTS_COLLECTION).doc(id)
  );

  return db.runTransaction(async (transaction) => {
    // --------------------------------------------
    // READS: সব Read Write-এর আগে
    // --------------------------------------------

    const orderSnap = await transaction.get(orderRef);

    if (orderSnap.exists) {
      throw new Error('এই Order ID আগে থেকেই ব্যবহার হয়েছে।');
    }

    const productSnaps = [];

    for (const ref of productRefs) {
      productSnaps.push(await transaction.get(ref));
    }

    const indexSnap = await transaction.get(indexRef);
    const metaSnap = await transaction.get(metaRef);

    const productMap = new Map();

    for (let i = 0; i < productSnaps.length; i++) {
      const snap = productSnaps[i];

      if (!snap.exists) {
        throw new Error('অর্ডারের একটি Product পাওয়া যায়নি।');
      }

      productMap.set(snap.id, {
        ref: productRefs[i],
        data: snap.data(),
      });
    }

    const changes = new Map();

    // --------------------------------------------
    // STOCK VALIDATION
    // --------------------------------------------

    for (const item of groups) {
      const product = productMap.get(item.productId);

      if (!product) {
        throw new Error('Product পাওয়া যায়নি।');
      }

      const variants = Array.isArray(product.data.variants)
        ? product.data.variants
        : [];

      const variant = variants.find(
        (v) => String(v.id || '') === item.variantId
      );

      if (!variant) {
        throw new Error('অর্ডারের Variant পাওয়া যায়নি।');
      }

      const oldStock = Number(variant.stock);

      if (!Number.isInteger(oldStock) || oldStock < item.qty) {
        throw new Error(
          `${item.productName || item.productSku} (${item.color}/${item.size}) - পর্যাপ্ত স্টক নেই।`
        );
      }

      const key = `${item.productId}:${item.variantId}`;

      const existing = changes.get(key);

      if (existing) {
        existing.qty += item.qty;
      } else {
        changes.set(key, {
          ...item,
          oldStock,
          qty: item.qty,
          newStock: oldStock - item.qty,
        });
      }
    }

    const now = Date.now();

    const auditEntries = [...changes.values()].map((item) => ({
      ...item,
      auditRef: db.collection('stock_audit').doc(
        `${safeId(orderId)}_${safeId(item.productId)}_${safeId(item.variantId)}_deduct`
      ),
    }));

    // --------------------------------------------
    // WRITES
    // --------------------------------------------

    for (const productId of productIds) {
      const product = productMap.get(productId);
      const variants = product.data.variants.map((variant) => {
        const change = changes.get(
          `${productId}:${variant.id}`
        );

        return change
          ? { ...variant, stock: change.newStock }
          : variant;
      });

      const totalStock = variants.reduce(
        (sum, variant) => sum + Number(variant.stock || 0),
        0
      );

      transaction.update(product.ref, {
        variants,
        totalStock,
        updatedAt: FieldValue.serverTimestamp(),
      });

      // Admin Product Index refresh
      if (indexSnap.exists) {
        const oldIndex = indexSnap.data()?.items?.[productId] || {};

        const nextIndex = {
          ...oldIndex,
          stock: totalStock,
          lowVariants: variants.filter(
            (v) => Number(v.stock) <= LOW_STOCK
          ).length,
          outVariants: variants.filter(
            (v) => Number(v.stock) === 0
          ).length,
          updatedAt: now,
        };

        transaction.update(
          indexRef,
          new FieldPath('items', productId),
          nextIndex,
          'updatedAt',
          now
        );
      }
    }

    // Bot cache version change
    transaction.set(
      metaRef,
      {
        version: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // Stock Audit entries
    for (const item of auditEntries) {
      transaction.create(item.auditRef, {
        productId: item.productId,
        productName: item.productName,
        sku: item.productSku,
        variantId: item.variantId,
        variantSku: item.variantSku,
        color: item.color,
        size: item.size,

        oldStock: item.oldStock,
        delta: -item.qty,
        newStock: item.newStock,

        reason: 'order_placed',
        source: 'facebook_messenger',
        orderId,

        actor: {
          type: 'bot',
          id: 'system',
        },

        createdAt: FieldValue.serverTimestamp(),
        createdAtMs: now,
      });
    }

    transaction.create(orderRef, {
      ...draft,
      stockDeducted: true,
      stockRestocked: false,
      stockDeductedAt: FieldValue.serverTimestamp(),
    });

    return {
      orderId,
      stockDeducted: true,
    };
  });
}

module.exports = {
  saveOrderWithStock,
};
