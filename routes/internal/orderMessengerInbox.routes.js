
'use strict';

const router = require('express').Router();
const crypto = require('crypto');

const { getPageConfig } = require('../../services/bot/pages.service');

const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v21.0';
const GRAPH_URL = `https://graph.facebook.com/${GRAPH_VERSION}`;

// 30 মিনিটের in-memory cache; Firestore read বাড়াবে না।
const CACHE_TTL = 30 * 60 * 1000;
const conversationCache = new Map();

function safeText(value, max = 150) {
  return String(value || '').trim().slice(0, max);
}

function isValidId(value) {
  return /^\d+$/.test(value);
}

function verifySecret(received) {
  const configured = process.env.ORDER_STATUS_WEBHOOK_SECRET;

  if (!configured || !received) return false;

  const expectedBuffer = Buffer.from(configured);
  const receivedBuffer = Buffer.from(received);

  if (expectedBuffer.length !== receivedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

function createInboxUrl(pageId, conversationId = '') {
  const url = new URL('https://business.facebook.com/latest/inbox/all');

  url.searchParams.set('asset_id', pageId);

  if (conversationId) {
    url.searchParams.set('conversation_id', conversationId);
  }

  return url.toString();
}

function getCachedConversation(key) {
  const cached = conversationCache.get(key);

  if (!cached) return null;

  if (cached.expiresAt <= Date.now()) {
    conversationCache.delete(key);
    return null;
  }

  return cached.value;
}

function setCachedConversation(key, value) {
  conversationCache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL,
  });
}

async function findConversation(pageId, psid, accessToken) {
  const cacheKey = `${pageId}:${psid}`;
  const cached = getCachedConversation(cacheKey);

  if (cached) return cached;

  const url = new URL(`${GRAPH_URL}/${pageId}/conversations`);

  url.searchParams.set('user_id', psid);
  url.searchParams.set('platform', 'MESSENGER');
  url.searchParams.set('fields', 'id,participants');
  url.searchParams.set('limit', '10');
  url.searchParams.set('access_token', accessToken);

  const response = await fetch(url.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(12000),
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.error) {
    const error = new Error(
      result.error?.message || 'Facebook Conversations API request failed.'
    );

    error.graphCode = result.error?.code || null;
    error.httpStatus = response.status;

    throw error;
  }

  const conversations = Array.isArray(result.data)
    ? result.data
    : [];

  // user_id filter-এর ফলাফলেও participant ID মিলিয়ে যাচাই করা হচ্ছে।
  const matched = conversations.find((conversation) => {
    const participants = conversation.participants?.data || [];

    return participants.some(
      (participant) => String(participant.id) === psid
    );
  });

  if (!matched?.id) {
    return null;
  }

  const value = String(matched.id);

  setCachedConversation(cacheKey, value);

  return value;
}

router.post('/', async (req, res) => {
  try {
    if (!verifySecret(req.get('x-order-status-secret'))) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized request.',
      });
    }

    const pageId = safeText(req.body?.pageId, 100);
    const psid = safeText(req.body?.psid, 150);

    if (!pageId || !psid || !isValidId(pageId) || !isValidId(psid)) {
      return res.status(400).json({
        success: false,
        error: 'Valid pageId এবং psid প্রয়োজন।',
      });
    }

    const page = await getPageConfig(pageId);

    if (
      !page?.accessToken ||
      page.active === false ||
      page.tokenInvalid
    ) {
      return res.status(400).json({
        success: false,
        error: 'Facebook Page inactive অথবা access token পাওয়া যায়নি।',
      });
    }

    const conversationId = await findConversation(
      pageId,
      psid,
      page.accessToken
    );

    const inboxUrl = createInboxUrl(pageId, conversationId || '');

    return res.json({
      success: true,
      conversationFound: Boolean(conversationId),
      conversationId: conversationId || null,
      inboxUrl,
      message: conversationId
        ? 'Customer conversation পাওয়া গেছে।'
        : 'Conversation পাওয়া যায়নি। Page Inbox খোলা যাবে।',
    });
  } catch (error) {
    console.error('[ORDER MESSENGER INBOX]', {
      message: error.message,
      graphCode: error.graphCode || null,
      httpStatus: error.httpStatus || null,
    });

    return res.status(502).json({
      success: false,
      error: 'Messenger conversation খুঁজে পাওয়া যায়নি।',
      reason: error.graphCode
        ? 'facebook_api_error'
        : 'request_failed',
    });
  }
});

module.exports = router;
