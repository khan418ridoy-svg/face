
'use strict';

const crypto = require('crypto');
const db = require('../../config/firebase');

const CONVERSATIONS = 'agentConversations';
const MAX_MESSAGE_LENGTH = 4000;
const MAX_ATTACHMENTS = 10;
const DEFAULT_MESSAGE_LIMIT = 100;
const MAX_CONVERSATION_LIMIT = 200;

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function cleanId(value, label) {
  const id = String(value || '').trim();

  if (!id || id.length > 200) {
    throw new Error(`${label} সঠিক নয়।`);
  }

  return id;
}

function makeConversationId(pageId, psid) {
  return crypto
    .createHash('sha256')
    .update(`${pageId}:${psid}`)
    .digest('hex');
}

function makeMessageId(messageId) {
  if (!messageId) {
    return crypto.randomUUID();
  }

  return crypto
    .createHash('sha256')
    .update(String(messageId))
    .digest('hex');
}

function cleanText(value) {
  return String(value || '')
    .trim()
    .slice(0, MAX_MESSAGE_LENGTH);
}

function cleanAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];

  return attachments
    .slice(0, MAX_ATTACHMENTS)
    .map((item) => ({
      type: String(item?.type || 'file').slice(0, 30),
      url: String(item?.url || '').slice(0, 2000),
      name: String(item?.name || '').slice(0, 200),
    }))
    .filter((item) => item.url);
}

function conversationRef(pageId, psid) {
  const id = makeConversationId(pageId, psid);

  return db.collection(CONVERSATIONS).doc(id);
}

function messageRef(pageId, psid, messageId) {
  return conversationRef(pageId, psid)
    .collection('messages')
    .doc(makeMessageId(messageId));
}

// --------------------------------------------------
// SAVE MESSAGE
// direction: inbound | outbound
// senderType: customer | bot | agent | system
// --------------------------------------------------

async function saveMessage({
  pageId,
  psid,
  messageId = '',
  direction,
  senderType,
  text = '',
  attachments = [],
  customerName = '',
  agentId = '',
}) {
  pageId = cleanId(pageId, 'Page ID');
  psid = cleanId(psid, 'Customer ID');

  if (!['inbound', 'outbound'].includes(direction)) {
    throw new Error('Message direction সঠিক নয়।');
  }

  if (!['customer', 'bot', 'agent', 'system'].includes(senderType)) {
    throw new Error('Message senderType সঠিক নয়।');
  }

  if (
    direction === 'inbound' &&
    senderType !== 'customer'
  ) {
    throw new Error('Inbound message অবশ্যই customer থেকে আসতে হবে।');
  }

  const messageText = cleanText(text);
  const files = cleanAttachments(attachments);

  if (!messageText && !files.length) {
    throw new Error('Message খালি রাখা যাবে না।');
  }

  const conversation = conversationRef(pageId, psid);

  const messageIdValue = makeMessageId(messageId);

  const message = conversation
    .collection('messages')
    .doc(messageIdValue);

  const now = Date.now();

  const messageData = {
    pageId,
    psid,
    messageId: String(messageId || ''),
    direction,
    senderType,
    text: messageText,
    attachments: files,
    agentId: senderType === 'agent'
      ? String(agentId || '').slice(0, 200)
      : '',
    createdAt: now,
  };

  let saved = false;

  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(message);

    // Meta webhook retry হলে একই message দ্বিতীয়বার save হবে না।
    if (existing.exists) {
      return;
    }

    const current = await transaction.get(conversation);

    const previous = current.exists
      ? current.data()
      : {};

    const update = {
      pageId,
      psid,

      customerName: String(
        customerName || previous.customerName || ''
      ).trim().slice(0, 150),

      lastMessageText: messageText || (
        files.length ? 'ছবি/ফাইল পাঠিয়েছেন' : ''
      ),

      lastMessageDirection: direction,
      lastMessageSender: senderType,

      lastMessageAt: now,
      updatedAt: now,

      messageCount: Number(previous.messageCount || 0) + 1,

      unreadCount:
        Number(previous.unreadCount || 0) +
        (direction === 'inbound' ? 1 : 0),

      createdAt: Number(previous.createdAt || now),
    };

    transaction.set(message, messageData);
    transaction.set(conversation, update, { merge: true });

    saved = true;
  });

  return {
    success: true,
    saved,
    duplicate: !saved,
    pageId,
    psid,
    messageId: messageIdValue,
  };
}

// --------------------------------------------------
// LIST CONVERSATIONS
// --------------------------------------------------

async function listConversations({
  pageId = '',
  limit = DEFAULT_MESSAGE_LIMIT,
} = {}) {
  const safeLimit = Math.min(
    Math.max(parseInt(limit, 10) || DEFAULT_MESSAGE_LIMIT, 1),
    MAX_CONVERSATION_LIMIT
  );

  let query = db.collection(CONVERSATIONS);

  if (pageId) {
    query = query.where(
      'pageId',
      '==',
      cleanId(pageId, 'Page ID')
    );
  }

  const snapshot = await query.get();

  const conversations = snapshot.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }));

  conversations.sort(
    (a, b) =>
      Number(b.lastMessageAt || 0) -
      Number(a.lastMessageAt || 0)
  );

  return conversations.slice(0, safeLimit);
}

// --------------------------------------------------
// GET CUSTOMER MESSAGES
// --------------------------------------------------

async function getMessages({
  pageId,
  psid,
  limit = DEFAULT_MESSAGE_LIMIT,
}) {
  pageId = cleanId(pageId, 'Page ID');
  psid = cleanId(psid, 'Customer ID');

  const safeLimit = Math.min(
    Math.max(parseInt(limit, 10) || DEFAULT_MESSAGE_LIMIT, 1),
    200
  );

  const snapshot = await conversationRef(pageId, psid)
    .collection('messages')
    .orderBy('createdAt', 'desc')
    .limit(safeLimit)
    .get();

  return snapshot.docs
    .map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }))
    .reverse();
}

// --------------------------------------------------
// MARK CONVERSATION AS READ
// --------------------------------------------------

async function markConversationRead(pageId, psid) {
  pageId = cleanId(pageId, 'Page ID');
  psid = cleanId(psid, 'Customer ID');

  const ref = conversationRef(pageId, psid);

  await ref.set(
    {
      unreadCount: 0,
      updatedAt: Date.now(),
    },
    { merge: true }
  );

  return {
    success: true,
    pageId,
    psid,
  };
}

// --------------------------------------------------
// EXPORT
// --------------------------------------------------

module.exports = {
  saveMessage,
  listConversations,
  getMessages,
  markConversationRead,
};
