
'use strict';

const crypto = require('crypto');
const router = require('express').Router();
const { Timestamp } = require('firebase-admin/firestore');

const db = require('../../config/firebase');
const verifySignature = require('../../middleware/verifySignature');

const {
  enqueueEvent,
  claimEvent,
  renewLease,
  completeEvent,
  failEvent,
} = require('../../services/queue/webhookQueue.service');

const {
  handleIncoming,
  markHandover,
} = require('../../services/bot/botEngine.service');

const { getPageConfig } = require('../../services/bot/pages.service');
const { toBase64 } = require('../../services/channels/media');

const {
  ensureFresh,
  peekProducts,
} = require('../../services/products.service');

const catalog = require('../../services/bot/catalog.service');
const { getMapping } = require('../../services/facebookPostMap.service');

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v21.0';
const GRAPH_URL = `https://graph.facebook.com/${GRAPH_VERSION}`;

const COMMENT_COLLECTION = 'facebookCommentEvents';
const QUEUE_COLLECTION = 'webhookEventQueue';

const WORKER_INTERVAL_MS = 2000;
const WORKER_BATCH_SIZE = 20;
const HEARTBEAT_INTERVAL_MS = 45000;

const PUBLIC_REPLY_TEXT =
  process.env.FACEBOOK_PUBLIC_COMMENT_REPLY ||
  'স্যার, বিস্তারিত জানতে ইনবক্স দেখুন। ❤️';

const customerProfileCache = new Map();

const PROFILE_TTL = 12 * 60 * 60 * 1000;
const PROFILE_FAIL_TTL = 2 * 60 * 1000;

let workerRunning = false;
let workerStopped = false;

// --------------------------------------------------
// COMMON HELPERS
// --------------------------------------------------

function safeString(value, maxLength = 1000) {
  return String(value || '').trim().slice(0, maxLength);
}

function makeEventId(type, pageId, sourceId) {
  return `${type}:${pageId}:${sourceId}`;
}

function commentDocumentId(commentId) {
  return crypto
    .createHash('sha256')
    .update(String(commentId))
    .digest('hex');
}

// --------------------------------------------------
// CUSTOMER PROFILE
// --------------------------------------------------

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

    url.searchParams.set('fields', 'first_name,last_name,name');
    url.searchParams.set('access_token', config.accessToken);

    const response = await fetch(url.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.error) {
      throw new Error(
        data.error?.message || 'Facebook profile পাওয়া যায়নি।'
      );
    }

    const name = safeString(
      data.name ||
      [data.first_name, data.last_name].filter(Boolean).join(' '),
      150
    );

    customerProfileCache.set(cacheKey, {
      name,
      expiresAt: Date.now() + (
        name ? PROFILE_TTL : PROFILE_FAIL_TTL
      ),
    });

    return name;

  } catch (error) {
    console.warn('[FACEBOOK CUSTOMER PROFILE]', error.message);

    customerProfileCache.set(cacheKey, {
      name: '',
      expiresAt: Date.now() + PROFILE_FAIL_TTL,
    });

    return '';
  }
}

// --------------------------------------------------
// GRAPH API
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
// PRODUCT HELPERS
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

  return candidates.find(value =>
    typeof value === 'string' &&
    /^https:\/\//i.test(value)
  ) || '';
}

function isAvailableProduct(product) {
  if (!product || !catalog.isProductActive(product)) {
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

function buildProductMessage(product, mapping) {
  const variants = catalog.inStock(product);

  let price = 0;
  let regularPrice = 0;

  if (variants.length) {
    const prices = variants
      .map(variant => catalog.priceOf(product, variant))
      .filter(value => value > 0);

    const regularPrices = variants
      .map(variant => catalog.regularPriceOf(product, variant))
      .filter(value => value > 0);

    price = prices.length ? Math.min(...prices) : 0;

    regularPrice = regularPrices.length
      ? Math.max(...regularPrices)
      : 0;

  } else {
    price = catalog.priceOf(product);
    regularPrice = catalog.regularPriceOf(product);
  }

  const name = safeString(
    product.name || product.title || 'প্রোডাক্ট',
    150
  );

  const sku = safeString(product.sku || mapping.sku || '', 100);
  const image = getProductImage(product);

  const discountPercent =
    regularPrice > price && price > 0
      ? Math.round(
          ((regularPrice - price) / regularPrice) * 100
        )
      : 0;

  const money = value =>
    new Intl.NumberFormat('bn-BD', {
      maximumFractionDigits: 0,
    }).format(value);

  const offerText = discountPercent > 0
    ? `নিয়মিত মূল্য ৳${money(regularPrice)} হলেও বর্তমানে ${money(discountPercent)}% ছাড়ে নির্দিষ্ট সময়ের জন্য মাত্র ৳${money(price)} টাকা!`
    : price > 0
      ? `পণ্যের মূল্য মাত্র ৳${money(price)} টাকা।`
      : '';

  const description = safeString(
    product.description ||
    product.shortDescription ||
    product.summary ||
    '',
    450
  );

  const text = [
    'আসসালামু আলাইকুম! ❤️',
    '',
    'আপনার পছন্দের পণ্যের বিস্তারিত:',
    '',
    `🛍️ ${name}`,
    sku ? `Product Code: ${sku}` : '',
    '',
    offerText,
    '',
    description,
    '',
    'অর্ডার করতে চাইলে আমাদের মেসেজে জানান। 😊',
  ].filter(Boolean).join('\n');

  return {
    text,
    image,
    price,
    regularPrice,
    discountPercent,
    offerText,
    sku,
    name,
  };
}

// --------------------------------------------------
// COMMENT STORAGE
// --------------------------------------------------

function getCommentRef(commentId) {
  return db
    .collection(COMMENT_COLLECTION)
    .doc(commentDocumentId(commentId));
}

async function getCommentState(commentId) {
  const snapshot = await getCommentRef(commentId).get();

  return snapshot.exists ? snapshot.data() : null;
}

async function initializeComment(commentId, data) {
  const ref = getCommentRef(commentId);

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (snapshot.exists) {
      return;
    }

    transaction.create(ref, {
      pageId: safeString(data.pageId),
      postId: safeString(data.postId),
      commentId: safeString(commentId),
      productId: safeString(data.productId),
      sku: safeString(data.sku, 100),
      status: 'processing',
      publicReplySent: false,
      privateReplySent: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
}

async function updateCommentStatus(commentId, data) {
  await getCommentRef(commentId).set(
    {
      ...data,
      updatedAt: Date.now(),
    },
    { merge: true }
  );
}

// --------------------------------------------------
// COMMENT REPLIES
// --------------------------------------------------

async function sendPublicCommentReply(commentId, accessToken) {
  return graphPost(
    `${encodeURIComponent(commentId)}/comments`,
    accessToken,
    { message: PUBLIC_REPLY_TEXT }
  );
}

async function sendPrivateCommentReply(
  pageId,
  accessToken,
  commentId,
  details
) {
  if (!accessToken) {
    throw new Error('Facebook Page Access Token পাওয়া যায়নি।');
  }

  const url = new URL(
    `${GRAPH_URL}/${encodeURIComponent(pageId)}/messages`
  );

  url.searchParams.set('access_token', accessToken);

  const response = await fetch(url.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },

    body: JSON.stringify({
      recipient: {
        comment_id: commentId,
      },

      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements: [
              {
                title: [
                  details.name,
                  details.sku ? `(${details.sku})` : '',
                ].filter(Boolean).join(' ').slice(0, 80),

                subtitle: safeString(details.offerText, 80),

                ...(details.image
                  ? { image_url: details.image }
                  : {}),
              },
            ],
          },
        },
      },
    }),

    signal: AbortSignal.timeout(12000),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.error) {
    throw new Error(
      data.error?.message ||
      `Facebook Private Reply API Error: ${response.status}`
    );
  }

  return data;
}

// --------------------------------------------------
// PROCESS COMMENT
// --------------------------------------------------

async function handleComment(pageId, value) {
  const item = safeString(value.item).toLowerCase();
  const verb = safeString(value.verb).toLowerCase();

  if (item !== 'comment' || verb !== 'add') {
    return;
  }

  const commentId = safeString(value.comment_id);
  const postId = safeString(value.post_id || value.parent_id);
  const customerId = safeString(value.from?.id);

  if (!commentId || !postId || !customerId) {
    return;
  }

  if (customerId === String(pageId)) {
    return;
  }

  const existing = await getCommentState(commentId);

  if (existing?.status === 'completed') {
    console.log('[FACEBOOK COMMENT] Already completed:', commentId);
    return;
  }

  const mapping = await getMapping(postId, pageId);

  if (!mapping) {
    throw new Error(`Product mapping not found for post ${postId}`);
  }

  await initializeComment(commentId, {
    pageId,
    postId,
    productId: mapping.productId,
    sku: mapping.sku,
  });

  await updateCommentStatus(commentId, {
    status: 'processing',
    lastError: null,
  });

  const config = await getPageConfig(pageId);

  if (!config?.accessToken || config.active === false) {
    throw new Error('Page inactive অথবা Access Token পাওয়া যায়নি।');
  }

  await ensureFresh({ sessionActive: false });

  const product = peekProducts().find(
    item => String(item.id) === String(mapping.productId)
  );

  if (!isAvailableProduct(product)) {
    await updateCommentStatus(commentId, {
      status: 'completed',
      ignoredReason: 'product_unavailable',
    });
    return;
  }

  const details = buildProductMessage(product, mapping);

  if (!details.price || details.price <= 0) {
    await updateCommentStatus(commentId, {
      status: 'completed',
      ignoredReason: 'invalid_product_price',
    });
    return;
  }

  let state = await getCommentState(commentId);

  if (!state?.publicReplySent) {
    try {
      await sendPublicCommentReply(
        commentId,
        config.accessToken
      );

      await updateCommentStatus(commentId, {
        publicReplySent: true,
        publicReplyAt: Date.now(),
      });

    } catch (error) {
      await updateCommentStatus(commentId, {
        status: 'failed',
        publicReplyError: safeString(error.message, 300),
      });

      throw error;
    }
  }

  state = await getCommentState(commentId);

  if (!state?.privateReplySent) {
    try {
      const result = await sendPrivateCommentReply(
        pageId,
        config.accessToken,
        commentId,
        details
      );

      await updateCommentStatus(commentId, {
        privateReplySent: true,
        privateReplyAt: Date.now(),
        privateMessageId: safeString(result.id),
        messengerUserId: safeString(result.user_id),
      });

    } catch (error) {
      await updateCommentStatus(commentId, {
        status: 'failed',
        privateReplyError: safeString(error.message, 300),
      });

      throw error;
    }
  }

  state = await getCommentState(commentId);

  if (state?.publicReplySent && state?.privateReplySent) {
    await updateCommentStatus(commentId, {
      status: 'completed',
      lastError: null,
    });

  } else {
    throw new Error('Comment reply সম্পূর্ণ হয়নি।');
  }

  console.log('[FACEBOOK COMMENT PROCESSED]', {
    pageId,
    postId,
    commentId,
    sku: details.sku,
    publicReplySent: true,
    privateReplySent: true,
  });
}

// --------------------------------------------------
// ATTACHMENT PROCESSOR
// --------------------------------------------------

async function processAttachments(attachments = []) {
  const images = [];

  for (const attachment of attachments) {
    const type = safeString(attachment.type || 'file');
    const url = attachment.payload?.url;

    if (!url) continue;

    if (type === 'image') {
      try {
        images.push(await toBase64(url));
      } catch (error) {
        console.error('[FACEBOOK IMAGE DOWNLOAD]', error.message);
      }
    }
  }

  return { images };
}

// --------------------------------------------------
// PROCESS MESSENGER EVENT
// --------------------------------------------------

async function handleMessengerEvent(pageId, event) {
  const message = event.message;

  if (!message && !event.postback) {
    return;
  }

  if (message?.is_echo) {
    const psid = event.recipient?.id;

    if (!psid) return;

    await markHandover(pageId, psid, {
      metadata: message.metadata,
      app_id: message.app_id,
    });

    return;
  }

  const psid = event.sender?.id;

  if (!psid) return;

  const messageText = safeString(message?.text, 10000);
  const messageId = safeString(message?.mid);

  const payload =
    message?.quick_reply?.payload ||
    event.postback?.payload ||
    '';

  const { images } = await processAttachments(
    message?.attachments || []
  );

  let customerName = '';

  try {
    const pageConfig = await getPageConfig(pageId);

    customerName = await getCustomerName(
      pageConfig,
      pageId,
      psid
    );

  } catch (error) {
    console.error('[FACEBOOK CUSTOMER NAME]', error.message);
  }

  await handleIncoming({
    pageId,
    psid,
    text: messageText,
    payload,
    mid: messageId,
    images,
    customerName,
  });
}

// --------------------------------------------------
// QUEUE EVENT PROCESSOR
// --------------------------------------------------

async function processQueuePayload(payload) {
  if (!payload || !payload.type || !payload.pageId) {
    throw new Error('Invalid queued Facebook event payload.');
  }

  if (payload.type === 'messaging') {
    return handleMessengerEvent(
      payload.pageId,
      payload.event
    );
  }

  if (payload.type === 'comment') {
    return handleComment(
      payload.pageId,
      payload.event
    );
  }

  throw new Error(`Unsupported webhook event type: ${payload.type}`);
}

// --------------------------------------------------
// WORKER: PROCESS ONE CLAIMED EVENT
// --------------------------------------------------

async function processClaimedEvent(job) {
  let leaseLost = false;
  let heartbeatBusy = false;

  const heartbeat = setInterval(async () => {
    if (heartbeatBusy || leaseLost) return;

    heartbeatBusy = true;

    try {
      const result = await renewLease(
        job.queueId,
        job.leaseToken
      );

      if (!result.success) {
        leaseLost = true;

        console.error('[WEBHOOK WORKER] Lease lost:', {
          queueId: job.queueId,
          status: result.status,
        });
      }

    } catch (error) {
      console.error(
        '[WEBHOOK WORKER] Lease renewal error:',
        error.message
      );
    } finally {
      heartbeatBusy = false;
    }
  }, HEARTBEAT_INTERVAL_MS);

  heartbeat.unref?.();

  try {
    await processQueuePayload(job.payload);

    if (leaseLost) {
      console.warn(
        '[WEBHOOK WORKER] Skipping completion; lease lost:',
        job.queueId
      );
      return;
    }

    const result = await completeEvent(
      job.queueId,
      job.leaseToken
    );

    if (!result.success) {
      console.warn('[WEBHOOK WORKER] Completion rejected:', {
        queueId: job.queueId,
        status: result.status,
      });
    }

  } catch (error) {
    console.error('[WEBHOOK WORKER] Event processing failed:', {
      queueId: job.queueId,
      attempts: job.attempts,
      message: error.message,
    });

    if (!leaseLost) {
      try {
        await failEvent(
          job.queueId,
          job.leaseToken,
          error
        );
      } catch (failError) {
        console.error(
          '[WEBHOOK WORKER] Could not schedule retry:',
          failError.message
        );
      }
    }

  } finally {
    clearInterval(heartbeat);
  }
}

// --------------------------------------------------
// WORKER: FETCH READY QUEUE EVENTS
// --------------------------------------------------

async function getReadyQueueDocuments() {
  const collection = db.collection(QUEUE_COLLECTION);
  const now = Timestamp.now();

  const [queuedSnapshot, retrySnapshot, expiredSnapshot] =
    await Promise.all([
      collection
        .where('status', '==', 'queued')
        .limit(WORKER_BATCH_SIZE)
        .get(),

      collection
        .where('status', '==', 'retry')
        .where('nextAttemptAt', '<=', now)
        .limit(WORKER_BATCH_SIZE)
        .get(),

      collection
        .where('status', '==', 'processing')
        .where('leaseUntil', '<=', now)
        .limit(WORKER_BATCH_SIZE)
        .get(),
    ]);

  const documents = new Map();

  for (const snapshot of [
    queuedSnapshot,
    retrySnapshot,
    expiredSnapshot,
  ]) {
    for (const document of snapshot.docs) {
      documents.set(document.id, document);
    }
  }

  return Array.from(documents.values())
    .slice(0, WORKER_BATCH_SIZE);
}

// --------------------------------------------------
// WORKER: RUN BATCH
// --------------------------------------------------

async function runWorkerBatch() {
  if (workerRunning || workerStopped) return;

  workerRunning = true;

  try {
    const documents = await getReadyQueueDocuments();

    for (const document of documents) {
      if (workerStopped) break;

      let job;

      try {
        job = await claimEvent(document.id);
      } catch (error) {
        console.error(
          '[WEBHOOK WORKER] Claim failed:',
          error.message
        );
        continue;
      }

      if (!job) continue;

      await processClaimedEvent(job);
    }

  } catch (error) {
    console.error(
      '[WEBHOOK WORKER] Polling error:',
      error.message
    );

  } finally {
    workerRunning = false;
  }
}

// --------------------------------------------------
// WORKER SCHEDULER
// --------------------------------------------------

function scheduleWorker() {
  if (workerStopped) return;

  const timer = setTimeout(async () => {
    try {
      await runWorkerBatch();
    } finally {
      scheduleWorker();
    }
  }, WORKER_INTERVAL_MS);

  timer.unref?.();
}

// --------------------------------------------------
// WEBHOOK VERIFICATION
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
// BUILD QUEUE ITEMS
// --------------------------------------------------

function buildQueueItems(body) {
  const items = [];

  if (body.object !== 'page') {
    return items;
  }

  for (const entry of body.entry || []) {
    const pageId = safeString(entry.id);

    if (!pageId) continue;

    // Messenger events
    for (const event of entry.messaging || []) {
      const messageId = safeString(event.message?.mid);

      const sourceId = messageId ||
        crypto
          .createHash('sha256')
          .update(JSON.stringify(event))
          .digest('hex');

      items.push({
        eventId: makeEventId(
          'messaging',
          pageId,
          sourceId
        ),

        payload: {
          type: 'messaging',
          pageId,
          event,
        },
      });
    }

    // Feed comment events
    for (const change of entry.changes || []) {
      if (change.field !== 'feed') continue;

      const value = change.value || {};

      console.log('[FACEBOOK FEED CHANGE RECEIVED]', {
        pageId,
        field: change.field,
        item: value.item || null,
        verb: value.verb || null,
        commentId: value.comment_id || null,
        postId: value.post_id || null,
      });

      if (
        String(value.item || '').toLowerCase() !== 'comment' ||
        String(value.verb || '').toLowerCase() !== 'add'
      ) {
        continue;
      }

      const commentId = safeString(value.comment_id);

      if (!commentId) {
        console.warn(
          '[FACEBOOK WEBHOOK] Comment ID missing; event ignored.'
        );
        continue;
      }

      items.push({
        eventId: makeEventId(
          'comment',
          pageId,
          commentId
        ),

        payload: {
          type: 'comment',
          pageId,
          event: value,
        },
      });
    }
  }

  return items;
}

// --------------------------------------------------
// WEBHOOK RECEIVE
// --------------------------------------------------

router.post('/', verifySignature, async (req, res) => {
  const body = req.body || {};

  console.log('[FACEBOOK WEBHOOK EVENT RECEIVED]', {
    object: body.object || null,

    entries: Array.isArray(body.entry)
      ? body.entry.length
      : 0,

    fields: (body.entry || []).flatMap(entry =>
      (entry.changes || []).map(change => change.field)
    ),

    messagingEvents: (body.entry || []).reduce(
      (total, entry) =>
        total + (entry.messaging || []).length,
      0
    ),
  });

  if (body.object !== 'page') {
    console.log('[FACEBOOK WEBHOOK] Ignored non-page event.');
    return res.sendStatus(200);
  }

  let queueItems;

  try {
    queueItems = buildQueueItems(body);

    // Save every event before returning HTTP 200 to Meta.
    for (const item of queueItems) {
      await enqueueEvent(item);
    }

  } catch (error) {
    console.error(
      '[FACEBOOK WEBHOOK] Queue save failed:',
      error.message
    );

    // Non-2xx allows Meta to retry the delivery.
    return res.status(503).json({
      success: false,
      message: 'Webhook event could not be saved.',
    });
  }

  console.log('[FACEBOOK WEBHOOK] Queue save completed:', {
    events: queueItems.length,
  });

  return res.sendStatus(200);
});

// --------------------------------------------------
// START WORKER
// --------------------------------------------------

scheduleWorker();

console.log('[FACEBOOK WEBHOOK] Durable queue worker started.');

module.exports = router;
