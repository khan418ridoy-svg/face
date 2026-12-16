
'use strict';

const router = require('express').Router();

const {
  getProductsFresh
} = require('../services/products.service');

const {
  normalizeProduct,
  isProductActive,
  inStock,
  lowestPrice,
  regularPriceOf,
  imageOf
} = require('../services/bot/catalog.service');

const {
  getPageConfig,
  listPages
} = require('../services/bot/pages.service');

const gemini = require('../services/ai/gemini.service');

const {
  saveMapping
} = require('../services/facebookPostMap.service');

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

const clean = (value) =>
  String(value ?? '').trim();

function validateId(value, label) {
  const id = clean(value);

  if (!id || id.length > 200 || id.includes('/')) {
    throw new Error(`${label} সঠিক নয়।`);
  }

  return id;
}

function getProduct(productId, products) {
  const product = products.find(
    item => String(item.id) === String(productId)
  );

  if (!product) {
    throw new Error('Firestore-এ Product পাওয়া যায়নি।');
  }

  const normalized = normalizeProduct(product);

  if (!isProductActive(normalized)) {
    throw new Error('এই Product Active নেই।');
  }

  return normalized;
}

function productFacts(product) {
  const variants = inStock(product);

  const price = lowestPrice(product);
  const regularPrice = regularPriceOf(
    product,
    variants[0] || {}
  );

  const discountPercent =
    regularPrice > price && price > 0
      ? Math.round(
          ((regularPrice - price) / regularPrice) * 100
        )
      : 0;

  const colors = [
    ...new Set(variants.map(v => v.color).filter(Boolean))
  ];

  const sizes = [
    ...new Set(variants.map(v => v.size).filter(Boolean))
  ];

  return {
    productId: product.id,
    name: product.name || product.title || '',
    sku: product.sku || '',
    description: product.description || '',
    brand: product.brand || '',
    price,
    regularPrice:
      regularPrice > price ? regularPrice : null,
    discountPercent,
    stock: variants.reduce(
      (sum, variant) => sum + Number(variant.stock || 0),
      0
    ),
    colors,
    sizes,
    image: imageOf(product)
  };
}

function validateFacts(facts) {
  if (!facts.name) {
    throw new Error('Product-এর নাম পাওয়া যায়নি।');
  }

  if (!facts.sku) {
    throw new Error('Product-এর SKU দেওয়া নেই।');
  }

  if (!facts.price || facts.price <= 0) {
    throw new Error('Product-এর Selling Price সঠিক নয়।');
  }

  if (!facts.image) {
    throw new Error(
      'Product-এর বৈধ HTTPS Image URL পাওয়া যায়নি।'
    );
  }

  if (facts.stock <= 0) {
    throw new Error('এই Product-এর Stock নেই।');
  }
}

function buildPrompt(facts, customInstruction = '') {
  return `
আপনি Nishat Fashion-এর একজন অভিজ্ঞ Facebook e-commerce copywriter।

নিচের Product তথ্য ব্যবহার করে একটি সম্পূর্ণ Facebook বিক্রয় পোস্ট তৈরি করুন।

PRODUCT DATA:
${JSON.stringify(facts, null, 2)}

লেখার নিয়ম:
1. সুন্দর, স্বাভাবিক ও আকর্ষণীয় বাংলা ভাষায় লিখবেন।
2. শুরুতে একটি আকর্ষণীয় Hook/Headline থাকবে।
3. Product-এর আসল নাম ও SKU সঠিকভাবে ব্যবহার করবেন।
4. Selling Price স্পষ্টভাবে উল্লেখ করবেন।
5. Regular Price থাকলে Discount Percentage ব্যবহার করে লিখবেন।
   উদাহরণ: "নিয়মিত মূল্য ১৫০০ টাকা, বর্তমানে ২০% ছাড়ে ১২০০ টাকা মাত্র!"
6. Discount না থাকলে Discount বা অফারের কথা লিখবেন না।
7. Color, Size, Stock ও Description-এ যে তথ্য আছে শুধু সেগুলোই লিখবেন।
8. Product সম্পর্কে কোনো সুবিধা, উপাদান, গুণমান বা বৈশিষ্ট্য বানিয়ে লিখবেন না।
9. Customer-কে Inbox-এ অর্ডার করতে বলবেন।
10. সর্বোচ্চ ৫টি প্রাসঙ্গিক Hashtag দেবেন।
11. ইংরেজি ও বাংলা মিশিয়ে অপ্রয়োজনীয় লেখা নয়।
12. আগের দাম ও বর্তমান দাম ভুলভাবে দেখাবেন না।
13. Stock সংখ্যা উল্লেখ করা বাধ্যতামূলক নয়।
14. পোস্টটি যেন সরাসরি Facebook-এ Publish করা যায়।

${customInstruction ? `অতিরিক্ত নির্দেশনা:\n${customInstruction}` : ''}

শুধু JSON দিন:
{
  "title": "সংক্ষিপ্ত পোস্টের শিরোনাম",
  "caption": "সম্পূর্ণ Facebook পোস্ট, Hashtag সহ"
}
`;
}

// --------------------------------------------------
// GET PAGES
// GET /api/facebook-product-posts/pages
// --------------------------------------------------

router.get('/pages', async (req, res) => {
  try {
    const pages = await listPages();

    const connected = pages
      .filter(page =>
        page.active !== false &&
        page.hasToken === true &&
        page.tokenInvalid !== true
      )
      .map(page => ({
        pageId: page.pageId,
        name: page.name || page.pageId,
        picture: page.picture || ''
      }));

    return res.json({
      success: true,
      pages: connected
    });

  } catch (error) {
    console.error('[FB PRODUCT POST PAGES]', error);

    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// --------------------------------------------------
// GET PRODUCTS
// GET /api/facebook-product-posts/products
// --------------------------------------------------

router.get('/products', async (req, res) => {
  try {
    const products = await getProductsFresh();

    const result = products
      .map(normalizeProduct)
      .filter(isProductActive)
      .map(product => {
        const facts = productFacts(product);

        return {
          id: product.id,
          name: facts.name,
          sku: facts.sku,
          price: facts.price,
          regularPrice: facts.regularPrice,
          discountPercent: facts.discountPercent,
          stock: facts.stock,
          colors: facts.colors,
          sizes: facts.sizes,
          image: facts.image,
          description: facts.description || ''
        };
      });

    return res.json({
      success: true,
      total: result.length,
      products: result
    });

  } catch (error) {
    console.error('[FB PRODUCT POST PRODUCTS]', error);

    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// --------------------------------------------------
// GENERATE POST WITH GEMINI
// POST /api/facebook-product-posts/generate
// --------------------------------------------------

router.post('/generate', async (req, res) => {
  try {
    const productId = validateId(
      req.body?.productId,
      'Product ID'
    );

    const products = await getProductsFresh();
    const product = getProduct(productId, products);

    const facts = productFacts(product);

    validateFacts(facts);

    const instruction = clean(
      req.body?.instruction
    ).slice(0, 1000);

    const result = await gemini.generateJSON(
      [
        {
          text: buildPrompt(facts, instruction)
        }
      ],
      'You are a professional Bengali Facebook e-commerce copywriter. Return valid JSON only. Never invent product facts, prices, discounts, stock, colors, sizes, or specifications.'
    );

    const title = clean(result.json?.title);
    const caption = clean(result.json?.caption);

    if (!caption) {
      throw new Error(
        'Gemini থেকে সম্পূর্ণ Post Caption পাওয়া যায়নি।'
      );
    }

    if (caption.length > 5000) {
      throw new Error(
        'Gemini Caption অনেক বড় হয়েছে। আবার Generate করুন।'
      );
    }

    return res.json({
      success: true,
      product: {
        id: product.id,
        name: facts.name,
        sku: facts.sku,
        image: facts.image
      },
      post: {
        title: title || facts.name,
        caption
      },
      gemini: {
        model: result.model,
        attempts: result.attempts
      }
    });

  } catch (error) {
    console.error('[FB PRODUCT POST GEMINI]', error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// --------------------------------------------------
// PUBLISH POST TO FACEBOOK + SAVE PRODUCT MAPPING
// POST /api/facebook-product-posts/publish
// --------------------------------------------------

router.post('/publish', async (req, res) => {
  let publishedPostId = '';

  try {
    const pageId = validateId(
      req.body?.pageId,
      'Facebook Page ID'
    );

    const productId = validateId(
      req.body?.productId,
      'Product ID'
    );

    const caption = clean(
      req.body?.caption
    );

    if (!caption) {
      throw new Error('Post Caption ফাঁকা রাখা যাবে না।');
    }

    if (caption.length > 5000) {
      throw new Error('Post Caption অনেক বড়।');
    }

    const [page, products] = await Promise.all([
      getPageConfig(pageId),
      getProductsFresh()
    ]);

    if (!page?.accessToken) {
      throw new Error(
        'এই Facebook Page-এর Access Token পাওয়া যায়নি।'
      );
    }

    if (page.active === false || page.tokenInvalid === true) {
      throw new Error(
        'এই Facebook Page Active নেই অথবা Token Invalid।'
      );
    }

    const product = getProduct(productId, products);
    const facts = productFacts(product);

    validateFacts(facts);

    const graphVersion =
      process.env.GRAPH_VERSION || 'v21.0';

    const endpoint =
      `https://graph.facebook.com/${graphVersion}/` +
      `${encodeURIComponent(pageId)}/photos`;

    const body = new URLSearchParams({
      url: facts.image,
      caption,
      published: 'true',
      access_token: page.accessToken
    });

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body,
      signal: AbortSignal.timeout(30000)
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok || result.error) {
      const message =
        result.error?.message ||
        `Facebook API Error: ${response.status}`;

      const error = new Error(message);

      error.facebookError = result.error || null;

      throw error;
    }

    // Photo publish response normally provides post_id.
    // Use id only as a fallback.
    publishedPostId = clean(
      result.post_id || result.id
    );

    if (!publishedPostId) {
      throw new Error(
        'Facebook Post সফল হয়েছে, কিন্তু Post ID পাওয়া যায়নি।'
      );
    }

    // Mapping must be saved only after Facebook publish succeeds.
    let mapping;

    try {
      mapping = await saveMapping({
        postId: publishedPostId,
        pageId,
        productId: product.id,
        sku: product.sku,
        active: true
      });

    } catch (mappingError) {
      console.error(
        '[FB PRODUCT POST MAPPING SAVE FAILED]',
        {
          pageId,
          postId: publishedPostId,
          productId: product.id,
          error: mappingError.message
        }
      );

      return res.status(502).json({
        success: false,
        published: true,
        mappingSaved: false,
        postId: publishedPostId,
        error:
          'Facebook-এ Post Publish হয়েছে, কিন্তু Product Mapping Save হয়নি: ' +
          mappingError.message
      });
    }

    console.log('[FACEBOOK PRODUCT POST PUBLISHED]', {
      pageId,
      postId: publishedPostId,
      productId: product.id,
      sku: product.sku,
      mappingDocumentId: mapping.documentId
    });

    return res.json({
      success: true,
      published: true,
      mappingSaved: true,
      message:
        'Facebook Post Publish এবং Product Mapping সফল হয়েছে।',
      postId: publishedPostId,
      pageId,
      product: {
        id: product.id,
        name: facts.name,
        sku: facts.sku
      },
      mapping
    });

  } catch (error) {
    console.error('[FB PRODUCT POST PUBLISH ERROR]', {
      postId: publishedPostId,
      error: error.message
    });

    return res.status(400).json({
      success: false,
      published: Boolean(publishedPostId),
      mappingSaved: false,
      postId: publishedPostId || null,
      error: error.message
    });
  }
});

module.exports = router;
