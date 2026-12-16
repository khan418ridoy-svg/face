
'use strict';

const router = require('express').Router();

const {
  getProductsFresh
} = require('../services/products.service');

const {
  normalizeProduct
} = require('../services/bot/catalog.service');

const {
  getMapping,
  saveMapping,
  disableMapping
} = require('../services/facebookPostMap.service');

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function clean(value) {
  return String(value ?? '').trim();
}

function validateId(value, label) {
  const id = clean(value);

  if (!id || id.length > 200 || id.includes('/')) {
    throw new Error(`${label} সঠিক নয়।`);
  }

  return id;
}

// --------------------------------------------------
// SAVE FACEBOOK POST → PRODUCT MAPPING
// POST /api/facebook-post-maps
// --------------------------------------------------

router.post('/', async (req, res) => {
  try {
    const postId = validateId(
      req.body?.postId,
      'Facebook Post ID'
    );

    const pageId = validateId(
      req.body?.pageId,
      'Facebook Page ID'
    );

    const sku = clean(req.body?.sku).toUpperCase();

    if (!sku) {
      return res.status(400).json({
        success: false,
        error: 'Product SKU প্রয়োজন।'
      });
    }

    if (sku.length > 100) {
      return res.status(400).json({
        success: false,
        error: 'Product SKU সঠিক নয়।'
      });
    }

    // সর্বশেষ Product Cache থেকে Product খোঁজা।
    const products = await getProductsFresh();

    const matches = products
      .map(normalizeProduct)
      .filter(product =>
        product.sku.toUpperCase() === sku
      );

    if (!matches.length) {
      return res.status(404).json({
        success: false,
        error: `এই SKU-এর Product পাওয়া যায়নি: ${sku}`
      });
    }

    if (matches.length > 1) {
      return res.status(409).json({
        success: false,
        error: `একাধিক Product-এ একই SKU পাওয়া গেছে: ${sku}`
      });
    }

    const product = matches[0];

    if (!product.id) {
      throw new Error('Product ID পাওয়া যায়নি।');
    }

    const mapping = await saveMapping({
      postId,
      pageId,
      productId: product.id,
      sku: product.sku,
      active: true
    });

    console.log('[FACEBOOK POST MAPPING SAVED]', {
      postId,
      pageId,
      productId: product.id,
      sku: product.sku
    });

    return res.json({
      success: true,
      message: 'Facebook Post-এর সঙ্গে Product Mapping সফল হয়েছে।',
      mapping,
      product: {
        id: product.id,
        sku: product.sku,
        name: product.name
      }
    });

  } catch (error) {
    console.error(
      '[FACEBOOK POST MAPPING ERROR]',
      error.message
    );

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// --------------------------------------------------
// GET EXISTING MAPPING
// GET /api/facebook-post-maps/:postId
// --------------------------------------------------

router.get('/:postId', async (req, res) => {
  try {
    const postId = validateId(
      req.params.postId,
      'Facebook Post ID'
    );

    const mapping = await getMapping(postId);

    if (!mapping) {
      return res.status(404).json({
        success: false,
        error: 'এই Facebook Post-এর Product Mapping পাওয়া যায়নি।'
      });
    }

    return res.json({
      success: true,
      mapping
    });

  } catch (error) {
    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// --------------------------------------------------
// DISABLE EXISTING MAPPING
// POST /api/facebook-post-maps/:postId/disable
// --------------------------------------------------

router.post('/:postId/disable', async (req, res) => {
  try {
    const postId = validateId(
      req.params.postId,
      'Facebook Post ID'
    );

    const result = await disableMapping(postId);

    return res.json({
      success: true,
      message: 'Product Mapping বন্ধ করা হয়েছে।',
      ...result
    });

  } catch (error) {
    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

module.exports = router;
