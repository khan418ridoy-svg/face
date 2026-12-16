
'use strict';

/**
 * services/agent/facebookInbox.service.js
 *
 * Facebook Messenger Inbox
 *
 * - Conversations সরাসরি Facebook Graph API থেকে load করে।
 * - Customer messages সরাসরি Facebook থেকে load করে।
 * - Firestore-এ কোনো message বা conversation save করে না।
 * - Page access token botPages collection থেকে নেয়।
 */

const { getPageConfig } = require('../bot/pages.service');

// --------------------------------------------------
// CONFIG
// --------------------------------------------------

const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v21.0';
const GRAPH_URL = `https://graph.facebook.com/${GRAPH_VERSION}`;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const REQUEST_TIMEOUT = 15000;
const CACHE_TTL = 15000;

const conversationCache = new Map();

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function cleanId(value, label) {
  const id = String(value || '').trim();

  if (!id || id.length > 200 || id.includes('/')) {
    throw new Error(`${label} সঠিক নয়।`);
  }

  return id;
}

function safeLimit(value) {
  return Math.min(
    Math.max(parseInt(value, 10) || DEFAULT_LIMIT, 1),
    MAX_LIMIT
  );
}

function timestamp(value) {
  const time = Date.parse(value || '');

  return Number.isFinite(time) ? time : Date.now();
}

function getCache(key) {
  const item = conversationCache.get(key);

  if (!item) return null;

  if (Date.now() > item.expiresAt) {
    conversationCache.delete(key);
    return null;
  }

  return item.data;
}

function setCache(key, data) {
  conversationCache.set(key, {
    data,
    expiresAt: Date.now() + CACHE_TTL,
  });
}

// --------------------------------------------------
// FACEBOOK GRAPH GET
// --------------------------------------------------

async function graphGet(path, accessToken, params = {}) {
  if (!accessToken) {
    throw new Error('Facebook Page Access Token পাওয়া যায়নি।');
  }

  const url = new URL(
    `${GRAPH_URL}/${String(path).replace(/^\/+/, '')}`
  );

  url.searchParams.set('access_token', accessToken);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.error) {
    const error = new Error(
      data.error?.message ||
      `Facebook Graph API Error: ${response.status}`
    );

    error.code = data.error?.code;
    error.status = response.status;

    throw error;
  }

  return data;
}

// --------------------------------------------------
// PAGE CONFIG
// --------------------------------------------------

async function getActivePage(pageId) {
  pageId = cleanId(pageId, 'Page ID');

  const page = await getPageConfig(pageId);

  if (!page) {
    throw new Error('Facebook Page configuration পাওয়া যায়নি।');
  }

  if (!page.accessToken) {
    throw new Error('Facebook Page Access Token পাওয়া যায়নি।');
  }

  if (page.active === false) {
    throw new Error('Facebook Page inactive রয়েছে।');
  }

  return page;
}

// --------------------------------------------------
// ATTACHMENTS
// --------------------------------------------------

function normalizeAttachments(attachments) {
  const data = Array.isArray(attachments?.data)
    ? attachments.data
    : [];

  return data.map(item => {
    const imageUrl =
      item.image_data?.url ||
      item.image_data?.preview_url ||
      '';

    const videoUrl =
      item.video_data?.url ||
      '';

    const fileUrl =
      item.file_url ||
      '';

    const url = imageUrl || videoUrl || fileUrl;

    return {
      type: String(
        item.mime_type || item.type || 'file'
      ),

      name: String(item.name || ''),

      url,

      mimeType: String(item.mime_type || ''),
    };
  }).filter(item => item.url);
}

// --------------------------------------------------
// NORMALIZE FACEBOOK MESSAGE
// --------------------------------------------------

function normalizeMessage(message, pageId) {
  const senderId = String(message.from?.id || '');

  const isPageMessage = senderId === String(pageId);

  const createdAt = timestamp(message.created_time);

  return {
    id: String(message.id || ''),

    messageId: String(message.id || ''),

    pageId: String(pageId),

    senderId,

    senderName: String(message.from?.name || ''),

    direction: isPageMessage
      ? 'outbound'
      : 'inbound',

    senderType: isPageMessage
      ? 'page'
      : 'customer',

    text: String(message.message || ''),

    attachments: normalizeAttachments(
      message.attachments
    ),

    createdAt,

    createdTime: message.created_time || '',
  };
}

// --------------------------------------------------
// FIND CUSTOMER IN PARTICIPANTS
// --------------------------------------------------

function getCustomer(participants, pageId) {
  const data = Array.isArray(participants?.data)
    ? participants.data
    : [];

  const customer = data.find(
    person => String(person.id) !== String(pageId)
  );

  if (!customer) return null;

  return {
    psid: String(customer.id || ''),
    name: String(customer.name || ''),
  };
}

// --------------------------------------------------
// GET CONVERSATION MESSAGES
// --------------------------------------------------

async function getMessagesByConversationId({
  conversationId,
  pageId,
  accessToken,
  limit = DEFAULT_LIMIT,
}) {
  const safeConversationId = cleanId(
    conversationId,
    'Conversation ID'
  );

  const result = await graphGet(
    `${encodeURIComponent(safeConversationId)}/messages`,
    accessToken,
    {
      fields:
        'id,created_time,from,to,message,attachments{mime_type,name,image_data,video_data,file_url}',

      limit: safeLimit(limit),
    }
  );

  const messages = Array.isArray(result.data)
    ? result.data
    : [];

  return messages
    .map(message => normalizeMessage(message, pageId))
    .sort((a, b) => a.createdAt - b.createdAt);
}

// --------------------------------------------------
// FIND CONVERSATION BY CUSTOMER PSID
// --------------------------------------------------

async function findConversation({
  pageId,
  psid,
  accessToken,
}) {
  pageId = cleanId(pageId, 'Page ID');
  psid = cleanId(psid, 'Customer ID');

  const result = await graphGet(
    `${encodeURIComponent(pageId)}/conversations`,
    accessToken,
    {
      platform: 'messenger',

      user_id: psid,

      fields: 'id,updated_time,participants',

      limit: 1,
    }
  );

  const conversations = Array.isArray(result.data)
    ? result.data
    : [];

  return conversations[0] || null;
}

// --------------------------------------------------
// LIST FACEBOOK CONVERSATIONS
// --------------------------------------------------

async function listConversations({
  pageId,
  limit = DEFAULT_LIMIT,
  forceRefresh = false,
} = {}) {
  pageId = cleanId(pageId, 'Page ID');

  const safeMax = safeLimit(limit);

  const cacheKey = `${pageId}:${safeMax}`;

  if (!forceRefresh) {
    const cached = getCache(cacheKey);

    if (cached) return cached;
  }

  const page = await getActivePage(pageId);

  const result = await graphGet(
    `${encodeURIComponent(pageId)}/conversations`,
    page.accessToken,
    {
      platform: 'messenger',

      fields: 'id,updated_time,participants',

      limit: safeMax,
    }
  );

  const rawConversations = Array.isArray(result.data)
    ? result.data
    : [];

  // Customer information
  const conversations = rawConversations
    .map(item => {
      const customer = getCustomer(
        item.participants,
        pageId
      );

      if (!customer?.psid) return null;

      return {
        id: String(item.id || ''),

        pageId,

        psid: customer.psid,

        customerName: customer.name || customer.psid,

        updatedAt: timestamp(item.updated_time),

        updatedTime: item.updated_time || '',
      };
    })
    .filter(Boolean);

  // Fetch latest message for each conversation.
  // Concurrency is limited to avoid too many Graph requests.

  let index = 0;

  const workers = Array.from(
    {
      length: Math.min(5, conversations.length),
    },
    async () => {
      while (index < conversations.length) {
        const current = conversations[index++];

        try {
          const messages = await getMessagesByConversationId({
            conversationId: current.id,
            pageId,
            accessToken: page.accessToken,
            limit: 1,
          });

          const latest = messages[messages.length - 1];

          current.lastMessageText = latest
            ? (
                latest.text ||
                (latest.attachments.length
                  ? 'ছবি/ফাইল পাঠিয়েছেন'
                  : '')
              )
            : '';

          current.lastMessageDirection = latest?.direction || '';

          current.lastMessageSender = latest?.senderType || '';

          current.lastMessageAt = latest?.createdAt ||
            current.updatedAt;

          current.lastMessageId = latest?.id || '';

        } catch (error) {
          console.warn(
            '[FACEBOOK INBOX LATEST MESSAGE]',
            current.psid,
            error.message
          );

          current.lastMessageText = '';
          current.lastMessageDirection = '';
          current.lastMessageSender = '';
          current.lastMessageAt = current.updatedAt;
        }

        current.unreadCount = 0;
        current.source = 'facebook';
      }
    }
  );

  await Promise.all(workers);

  conversations.sort(
    (a, b) => b.lastMessageAt - a.lastMessageAt
  );

  const output = {
    success: true,

    source: 'facebook',

    conversations,

    total: conversations.length,

    hasMore: Boolean(result.paging?.next),

    nextCursor: result.paging?.cursors?.after || null,
  };

  setCache(cacheKey, output);

  return output;
}

// --------------------------------------------------
// GET CUSTOMER MESSAGES DIRECTLY FROM FACEBOOK
// --------------------------------------------------

async function getMessages({
  pageId,
  psid,
  limit = DEFAULT_LIMIT,
} = {}) {
  pageId = cleanId(pageId, 'Page ID');
  psid = cleanId(psid, 'Customer ID');

  const page = await getActivePage(pageId);

  const conversation = await findConversation({
    pageId,
    psid,
    accessToken: page.accessToken,
  });

  if (!conversation?.id) {
    return {
      success: true,
      source: 'facebook',
      pageId,
      psid,
      messages: [],
      total: 0,
    };
  }

  const messages = await getMessagesByConversationId({
    conversationId: conversation.id,
    pageId,
    accessToken: page.accessToken,
    limit: safeLimit(limit),
  });

  return {
    success: true,

    source: 'facebook',

    pageId,

    psid,

    conversationId: String(conversation.id),

    messages,

    total: messages.length,
  };
}

// --------------------------------------------------
// CACHE CLEAR
// --------------------------------------------------

function clearCache(pageId = '') {
  if (!pageId) {
    conversationCache.clear();
    return;
  }

  const prefix = `${String(pageId)}:`;

  for (const key of conversationCache.keys()) {
    if (key.startsWith(prefix)) {
      conversationCache.delete(key);
    }
  }
}

// --------------------------------------------------
// EXPORT
// --------------------------------------------------

module.exports = {
  listConversations,
  getMessages,
  clearCache,
};
