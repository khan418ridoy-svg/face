
'use strict';

const router = require('express').Router();

const db = require('../../config/firebase');

const verifySignature = require('../../middleware/verifySignature');

const {
  handleIncoming,
  markHandover,
} = require('../../services/bot/botEngine.service');

const {
  getPageConfig,
} = require('../../services/bot/pages.service');

const {
  saveMessage,
} = require('../../services/agent/agentChat.service');

const {
  toBase64,
} = require('../../services/channels/media');

const {
  ensureFresh,
  peekProducts,
} = require('../../services/products.service');

const catalog = require('../../services/bot/catalog.service');

const {
  getMapping,
} = require('../../services/facebookPostMap.service');

// --------------------------------------------------
// CONFIG
// --------------------------------------------------

const GRAPH_VERSION =
  process.env.GRAPH_VERSION || 'v21.0';

const GRAPH_URL =
  `https://graph.facebook.com/${GRAPH_VERSION}`;

const COMMENT_COLLECTION = 'facebookCommentEvents';

const PUBLIC_REPLY_TEXT =
  process.env.FACEBOOK_PUBLIC_COMMENT_REPLY ||
  'স্যার, বিস্তারিত জানতে ইনবক্স দেখুন। ❤️';

// --------------------------------------------------
// CUSTOMER PROFILE CACHE
// --------------------------------------------------

const customerProfileCache = new Map();

const PROFILE_TTL = 12 * 60 * 60 * 1000;
const PROFILE_FAIL_TTL = 2 * 60 * 1000;

async function getCustomerName(config, pageId, psid) {
  const cacheKey = `${pageId}:${psid}`;
  const cached = customerProfileCache.get(cacheKey);

  if (cached && Date.now() < cached.expiresAt) {
    return cached.name || '';
  }

  if (!config?.accessToken) return '';

  try {
    const url = new URL(
      `${GRAPH_URL}/${encodeURIComponent(psid)}`
    );

    url.searchParams.set(
      'fields',
      'first_name,last_name,name'
    );

    url.searchParams.set(
      'access_token',
      config.accessToken
    );

    const response = await fetch(url.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error) {
      throw new Error(
        data.error?.message ||
        'Facebook profile পাওয়া যায়নি।'
      );
    }

    const name = String(
      data.name ||
      [data.first_name, data.last_name]
        .filter(Boolean)
        .join(' ')
    )
      .trim()
      .slice(0, 150);

    customerProfileCache.set(cacheKey, {
      name,
      expiresAt: Date.now() + (
        name ? PROFILE_TTL : PROFILE_FAIL_TTL
      ),
    });

    return name;

  } catch (error) {
    console.warn(
      '[FACEBOOK CUSTOMER PROFILE]',
      error.message
    );

    customerProfileCache.set(cacheKey, {
      name: '',
      expiresAt: Date.now() + PROFILE_FAIL_TTL,
    });

    return '';
  }
}

// --------------------------------------------------
// GRAPH API REQUEST
// --------------------------------------------------

async function graphPost(path, accessToken, params = {}) {
  if (!accessToken) {
    throw new Error('Facebook Page Access Token পাওয়া যায়নি।');
  }

  const url = new URL(
    `${GRAPH_URL}/${path.replace(/^\/+/, '')}`
  );

  const body = new URLSearchParams();

  body.set('access_token', accessToken);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      body.set(key, String(value));
    }
  }

  const response = await fetch(url.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(12000),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.error) {
    const error = new Error(
      data.error?.message ||
      `Facebook API Error: ${response.status}`
    );

    error.code = data.error?.code;
    error.status = response.status;

    throw error;
  }

  return data;
}

// --------------------------------------------------
// PRODUCT IMAGE
// --------------------------------------------------

function getProductImage(product) {
  const firstImage = Array.isArray(product.images)
    ? product.images[0]
    : null;

  const candidates = [
    product.image,
    product.imageUrl,
    product.thumbnail,
    firstImage?.url,
    firstImage?.secure_url,
    typeof firstImage === 'string' ? firstImage : '',
  ];

  return candidates.find(
    (value) =>
      typeof value === 'string' &&
      /^https:\/\//i.test(value)
  ) || '';
}

// --------------------------------------------------
// PRODUCT AVAILABILITY
// --------------------------------------------------

function isAvailableProduct(product) {
  if (!product) return false;

  if (!catalog.isProductActive(product)) {
    return false;
  }

  const variants = catalog.inStock(product);

  if (Array.isArray(product.variants) && product.variants.length) {
    return variants.length > 0;
  }

  const stock = Number(
    product.totalStock ??
    product.stock ??
    product.stockQuantity ??
    0
  );

  return stock > 0;
}

// --------------------------------------------------
// PRODUCT DETAILS
// --------------------------------------------------

function buildProductMessage(product, mapping) {
  const variants = catalog.inStock(product);

  let price = 0;
  let regularPrice = 0;

  if (variants.length) {
    price = Math.min(
      ...variants.map((variant) =>
        catalog.priceOf(product, variant)
      ).filter((value) => value > 0)
    );

    regularPrice = Math.max(
      ...variants.map((variant) =>
        catalog.regularPriceOf(product, variant)
      ).filter((value) => value > 0)
    );
  } else {
    price = catalog.priceOf(product);
    regularPrice = catalog.regularPriceOf(product);
  }

  const name = String(
    product.name || product.title || 'প্রোডাক্ট'
  ).trim();

  const sku = String(
    product.sku || mapping.sku || ''
  ).trim();

  const description = String(
    product.description ||
    product.shortDescription ||
    product.summary ||
    ''
  )
    .trim()
    .slice(0, 450);

  const image = getProductImage(product);

  const lines = [
    `আসসালামু আলাইকুম! ❤️`,
    '',
    `আপনার পছন্দের পণ্যের বিস্তারিত:`,
    '',
    `🛍️ ${name}`,
    sku ? `Product Code: ${sku}` : '',
    '',
    regularPrice > price && price > 0
      ? `আগের দাম: ৳${regularPrice}\nবর্তমান দাম: ৳${price}`
      : price > 0
        ? `দাম: ৳${price}`
        : '',
    '',
    description,
    '',
    image
      ? `🖼️ পণ্যের ছবি:\n${image}`
      : '',
    '',
    'অর্ডার করতে চাইলে আমাদের মেসেজে জানান। 😊',
  ];

  return {
    text: lines.filter(Boolean).join('\n'),
    image,
    price,
    regularPrice,
    sku,
    name,
  };
}

// --------------------------------------------------
// ATOMIC COMMENT DEDUPLICATION
// --------------------------------------------------

async function reserveComment(commentId, data) {
  const id = String(commentId || '').trim();

  if (!id || id.includes('/')) {
    return false;
  }

  const ref = db
    .collection(COMMENT_COLLECTION)
    .doc(id);

  try {
    await ref.create({
      ...data,
      status: 'processing',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    return true;

  } catch (error) {
    // Firestore ALREADY_EXISTS
    if (
      error.code === 6 ||
      error.code === 'already-exists' ||
      error.code === 'ALREADY_EXISTS'
    ) {
      return false;
    }

    throw error;
  }
}

// --------------------------------------------------
// COMMENT STATUS
// --------------------------------------------------

async function updateCommentStatus(commentId, data) {
  await db
    .collection(COMMENT_COLLECTION)
    .doc(String(commentId))
    .set(
      {
        ...data,
        updatedAt: Date.now(),
      },
      { merge: true }
    );
}

// --------------------------------------------------
// PUBLIC COMMENT REPLY
// --------------------------------------------------

async function sendPublicCommentReply(
  commentId,
  accessToken
) {
  return graphPost(
    `${encodeURIComponent(commentId)}/comments`,
    accessToken,
    {
      message: PUBLIC_REPLY_TEXT,
    }
  );
}

// --------------------------------------------------
// PRIVATE MESSENGER REPLY
// --------------------------------------------------

async function sendPrivateCommentReply(
  commentId,
  accessToken,
  message
) {
  // Meta Private Reply endpoint supports text message.
  // Direct image attachment is not supported here.
  return graphPost(
    `${encodeURIComponent(commentId)}/private_replies`,
    accessToken,
    {
      message,
    }
  );
}

// --------------------------------------------------
// PROCESS FACEBOOK COMMENT
// --------------------------------------------------

async function handleComment(pageId, value) {
  const item = String(value.item || '').toLowerCase();
  const verb = String(value.verb || '').toLowerCase();

  // শুধু নতুন Comment প্রসেস হবে।
  if (item !== 'comment' || verb !== 'add') {
    return;
  }

  const commentId = String(
    value.comment_id || ''
  ).trim();

  const postId = String(
    value.post_id || value.parent_id || ''
  ).trim();

  const customerId = String(
    value.from?.id || ''
  ).trim();

  const customerName = String(
    value.from?.name || ''
  ).trim();

  if (!commentId || !postId || !customerId) {
    return;
  }

  // নিজের Page-এর Comment বাদ।
  if (customerId === String(pageId)) {
    return;
  }

  // ------------------------------------------------
  // POST MAPPING CACHE
  // ------------------------------------------------

  const mapping = await getMapping(postId, pageId);

  if (!mapping) {
    return;
  }

  // ------------------------------------------------
  // COMMENT DUPLICATE CHECK
  // ------------------------------------------------

  const reserved = await reserveComment(commentId, {
    pageId: String(pageId),
    postId,
    commentId,
    customerId,
    customerName,
    commentText: String(value.message || '').slice(0, 1000),
    productId: mapping.productId,
    sku: mapping.sku,
  });

  if (!reserved) {
    console.log(
      '[FACEBOOK COMMENT] Duplicate ignored:',
      commentId
    );

    return;
  }

  let publicReplySent = false;
  let privateReplySent = false;

  try {
    // ------------------------------------------------
    // PAGE CONFIG
    // ------------------------------------------------

    const config = await getPageConfig(pageId);

    if (
      !config?.accessToken ||
      config.active === false
    ) {
      throw new Error(
        'Page inactive অথবা Access Token পাওয়া যায়নি।'
      );
    }

    // ------------------------------------------------
    // PRODUCT CACHE
    // ------------------------------------------------

    await ensureFresh({
      sessionActive: false,
    });

    const product = peekProducts().find(
      (item) =>
        String(item.id) === String(mapping.productId)
    );

    if (!isAvailableProduct(product)) {
      await updateCommentStatus(commentId, {
        status: 'product_unavailable',
        publicReplySent: false,
        privateReplySent: false,
      });

      return;
    }

    // ------------------------------------------------
    // BUILD MESSAGE
    // ------------------------------------------------

    const details = buildProductMessage(
      product,
      mapping
    );

    if (!details.price || details.price <= 0) {
      await updateCommentStatus(commentId, {
        status: 'invalid_product_price',
      });

      return;
    }

    // ------------------------------------------------
    // PUBLIC COMMENT REPLY
    // ------------------------------------------------

    try {
      await sendPublicCommentReply(
        commentId,
        config.accessToken
      );

      publicReplySent = true;

      await updateCommentStatus(commentId, {
        publicReplySent: true,
        publicReplyAt: Date.now(),
      });

    } catch (error) {
      console.error(
        '[FACEBOOK PUBLIC COMMENT REPLY]',
        error.message
      );

      await updateCommentStatus(commentId, {
        publicReplySent: false,
        publicReplyError: error.message.slice(0, 300),
      });
    }

    // ------------------------------------------------
    // PRIVATE INBOX REPLY
    // ------------------------------------------------

    try {
      const result = await sendPrivateCommentReply(
        commentId,
        config.accessToken,
        details.text
      );

      privateReplySent = true;

      await updateCommentStatus(commentId, {
        privateReplySent: true,
        privateReplyAt: Date.now(),
        privateMessageId: result.id || '',
        messengerUserId: result.user_id || '',
      });

    } catch (error) {
      console.error(
        '[FACEBOOK PRIVATE REPLY]',
        error.message
      );

      await updateCommentStatus(commentId, {
        privateReplySent: false,
        privateReplyError: error.message.slice(0, 300),
      });
    }

    // ------------------------------------------------
    // FINAL STATUS
    // ------------------------------------------------

    await updateCommentStatus(commentId, {
      status:
        publicReplySent && privateReplySent
          ? 'completed'
          : publicReplySent || privateReplySent
            ? 'partial'
            : 'failed',

      publicReplySent,
      privateReplySent,
    });

    console.log(
      '[FACEBOOK COMMENT PROCESSED]',
      {
        pageId,
        postId,
        commentId,
        sku: details.sku,
        publicReplySent,
        privateReplySent,
      }
    );

  } catch (error) {
    console.error(
      '[FACEBOOK COMMENT PROCESSING]',
      error.message
    );

    await updateCommentStatus(commentId, {
      status: 'failed',
      error: error.message.slice(0, 500),
      publicReplySent,
      privateReplySent,
    }).catch(() => {});
  }
}

// --------------------------------------------------
// WEBHOOK VERIFY
// --------------------------------------------------

router.get('/', (req, res) => {
  if (
    req.query['hub.mode'] === 'subscribe' &&
    req.query['hub.verify_token'] === process.env.VERIFY_TOKEN
  ) {
    return res
      .status(200)
      .send(req.query['hub.challenge']);
  }

  return res.sendStatus(403);
});

// --------------------------------------------------
// WEBHOOK RECEIVE
// --------------------------------------------------

console.log('[FACEBOOK WEBHOOK EVENT RECEIVED]', {
  object: req.body?.object,
  entries: req.body?.entry?.length || 0,
  fields: (req.body?.entry || []).flatMap(entry =>
    (entry.changes || []).map(change => change.field)
  ),
  messagingEvents: (req.body?.entry || []).reduce(
    (total, entry) => total + (entry.messaging || []).length,
    0
  ),
});

  if (req.body.object !== 'page') return;

  for (const entry of req.body.entry || []) {
    const pageId = String(entry.id || '');

    // ----------------------------------------------
    // MESSENGER EVENTS
    // ----------------------------------------------

    for (const event of entry.messaging || []) {
      handle(pageId, event).catch((error) => {
        console.error(
          '[FACEBOOK WEBHOOK MESSAGING]',
          error.message
        );
      });
    }

    // ----------------------------------------------
    // PAGE FEED / COMMENT EVENTS
    // ----------------------------------------------

    for (const change of entry.changes || []) {
      if (change.field !== 'feed') continue;

      const value = change.value || {};

      handleComment(pageId, value).catch((error) => {
        console.error(
          '[FACEBOOK WEBHOOK COMMENT]',
          error.message
        );
      });
    }
  }
});

// --------------------------------------------------
// ATTACHMENT PROCESSOR
// --------------------------------------------------

async function processAttachments(attachments = []) {
  const images = [];
  const storedAttachments = [];

  for (const attachment of attachments) {
    const type = String(attachment.type || 'file');
    const url = attachment.payload?.url;

    if (!url) continue;

    if (type === 'image') {
      try {
        images.push(await toBase64(url));
      } catch (error) {
        console.error(
          '[FACEBOOK IMAGE DOWNLOAD]',
          error.message
        );
      }
    }

    storedAttachments.push({
      type,
      url,
      name:
        type === 'image'
          ? 'Customer image'
          : type,
    });
  }

  return {
    images,
    storedAttachments,
  };
}

// --------------------------------------------------
// PROCESS MESSENGER EVENT
// --------------------------------------------------

async function handle(pageId, event) {
  const message = event.message;

  if (!message && !event.postback) return;

  // ------------------------------------------------
  // PAGE ECHO: BOT / AGENT MESSAGE
  // ------------------------------------------------

  if (message?.is_echo) {
    const psid = event.recipient?.id;

    if (!psid) return;

    const messageId = String(message.mid || '');

    const messageText = String(
      message.text || ''
    ).trim();

    const {
      storedAttachments,
    } = await processAttachments(
      message.attachments || []
    );

    const isBotMessage =
      message.metadata === 'BOT' ||
      (
        process.env.META_APP_ID &&
        String(message.app_id) ===
          String(process.env.META_APP_ID)
      );

    const senderType = isBotMessage
      ? 'bot'
      : 'agent';

    const storedText =
      messageText ||
      (
        storedAttachments.length
          ? 'ছবি/ফাইল পাঠানো হয়েছে'
          : ''
      );

    if (storedText || storedAttachments.length) {
      try {
        await saveMessage({
          pageId,
          psid,
          messageId,
          direction: 'outbound',
          senderType,
          text: storedText,
          attachments: storedAttachments,
        });
      } catch (error) {
        console.error(
          '[AGENT CHAT ECHO SAVE]',
          error.message
        );
      }
    }

    try {
      await markHandover(
        pageId,
        psid,
        {
          metadata: message.metadata,
          app_id: message.app_id,
        }
      );
    } catch (error) {
      console.error(
        '[AGENT HANDOVER]',
        error.message
      );
    }

    return;
  }

  // ------------------------------------------------
  // CUSTOMER MESSAGE
  // ------------------------------------------------

  const psid = event.sender?.id;

  if (!psid) return;

  const messageText = String(
    message?.text || ''
  ).trim();

  const messageId = String(
    message?.mid || ''
  );

  const payload =
    message?.quick_reply?.payload ||
    event.postback?.payload ||
    '';

  const {
    images,
    storedAttachments,
  } = await processAttachments(
    message?.attachments || []
  );

  // ------------------------------------------------
  // CUSTOMER NAME
  // ------------------------------------------------

  let customerName = '';

  try {
    const pageConfig = await getPageConfig(pageId);

    customerName = await getCustomerName(
      pageConfig,
      pageId,
      psid
    );

  } catch (error) {
    console.error(
      '[FACEBOOK CUSTOMER NAME]',
      error.message
    );
  }

  // ------------------------------------------------
  // SAVE INBOUND MESSAGE
  // ------------------------------------------------

  let storedText = messageText || payload;

  if (!storedText && storedAttachments.length) {
    storedText = 'ছবি/ফাইল পাঠিয়েছেন';
  }

  if (storedText || storedAttachments.length) {
    try {
      await saveMessage({
        pageId,
        psid,
        messageId,
        direction: 'inbound',
        senderType: 'customer',
        text: storedText,
        attachments: storedAttachments,
        customerName,
      });

    } catch (error) {
      console.error(
        '[AGENT CUSTOMER MESSAGE SAVE]',
        error.message
      );
    }
  }

  // ------------------------------------------------
  // EXISTING BOT ENGINE
  // ------------------------------------------------

  await handleIncoming({
    pageId,
    psid,
    text: messageText,
    payload,
    mid: messageId,
    images,
  });
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = router;
