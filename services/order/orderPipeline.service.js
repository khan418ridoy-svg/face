
'use strict';

/**
 * services/order/orderPipeline.service.js
 *
 * Nishat Fashion - Order Pipeline
 *
 * Responsibilities:
 * - Receive customer messages from WhatsApp / Facebook
 * - Load fresh product catalog
 * - Extract order data using Order AI
 * - Save verified order draft to Firestore
 * - Send optional customer acknowledgement
 *
 * Gemini transport is handled by:
 * services/ai/gemini.service.js
 *
 * Order parsing is handled by:
 * services/order/orderAI.service.js
 */

const db = require('../../config/firebase');

const {
  processOrder,
  saveOrder,
  SOURCES
} = require('./orderAI.service');

const {
  getProductsFresh
} = require('../products.service');

const {
  sendText
} = require('../channels');

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const AUTO_REPLY =
  String(process.env.AUTO_REPLY || '').toLowerCase() === 'true';

const REPLY =
  'আপনার অর্ডারের মেসেজটি পেয়েছি। ' +
  'আমাদের টিম শীঘ্রই অর্ডারটি যাচাই করে আপনার সাথে যোগাযোগ করবে। ' +
  'ধন্যবাদ!';

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function safeString(value, maxLength = 2000) {
  return String(value ?? '')
    .trim()
    .slice(0, maxLength);
}

function validateInput({
  source,
  senderId,
  text,
  images
}) {
  if (!SOURCES.includes(source)) {
    throw new Error(
      `Unsupported order source: ${source}`
    );
  }

  if (!safeString(senderId, 200)) {
    throw new Error('Customer senderId is required.');
  }

  if (typeof text !== 'string') {
    throw new Error('Customer text must be a string.');
  }

  if (!Array.isArray(images)) {
    throw new Error('Customer images must be an array.');
  }

  if (!text.trim() && images.length === 0) {
    return false;
  }

  return true;
}

// --------------------------------------------------
// MAIN PIPELINE
// --------------------------------------------------

async function handleConversation({
  source,
  senderId,
  senderName = '',
  text = '',
  images = []
} = {}) {

  // ----------------------------------------------
  // INPUT VALIDATION
  // ----------------------------------------------

  const hasMessage = validateInput({
    source,
    senderId,
    text,
    images
  });

  if (!hasMessage) {
    return {
      success: true,
      ignored: true,
      reason: 'Empty customer message.'
    };
  }

  console.log(
    `[order] Incoming message | source=${source} | sender=${safeString(senderId, 80)}`
  );

  // ----------------------------------------------
  // LOAD PRODUCT CATALOG
  // ----------------------------------------------

  const products = await getProductsFresh();

  if (!Array.isArray(products)) {
    throw new Error(
      'Product service returned an invalid catalog.'
    );
  }

  // ----------------------------------------------
  // PROCESS CUSTOMER MESSAGE WITH ORDER AI
  // ----------------------------------------------

  const draft = await processOrder({
    source,
    text: safeString(text, 2000),
    images,
    products
  });

  if (!draft || typeof draft !== 'object') {
    throw new Error(
      'Order AI returned an invalid draft.'
    );
  }

  // ----------------------------------------------
  // NORMAL CONVERSATION
  // ----------------------------------------------

  if (!draft.isOrder) {
    console.log(
      `[order] Not an order | source=${source} | sender=${safeString(senderId, 80)}`
    );

    return {
      success: true,
      isOrder: false,
      saved: false
    };
  }

  // ----------------------------------------------
  // CUSTOMER INFORMATION
  // ----------------------------------------------

  draft.customer = {
    ...(draft.customer || {})
  };

  if (!draft.customer.name && senderName) {
    draft.customer.name = safeString(senderName, 100);
  }

  if (
    source === 'whatsapp' &&
    !draft.customer.phone
  ) {
    draft.customer.phone = safeString(senderId, 30);
  }

  // ----------------------------------------------
  // ORDER CHANNEL INFORMATION
  // ----------------------------------------------

  draft.channel = {
    source,
    senderId: safeString(senderId, 200),
    senderName: safeString(senderName, 100)
  };

  draft.rawMessage = safeString(text, 2000);

  draft.adminSeen = false;

  // ----------------------------------------------
  // SAVE ORDER
  // ----------------------------------------------

  const orderId = await saveOrder(db, draft);

  console.log(
    `[order] Saved | source=${source} | orderId=${orderId} | review=${Boolean(draft.needsReview)}`
  );

  // ----------------------------------------------
  // CUSTOMER ACKNOWLEDGEMENT
  // ----------------------------------------------

  let replySent = false;

  if (AUTO_REPLY) {
    try {
      await sendText(
        source,
        senderId,
        REPLY
      );

      replySent = true;

    } catch (error) {
      console.error(
        '[order] Customer acknowledgement failed:',
        error.message
      );
    }
  }

  // ----------------------------------------------
  // RESULT
  // ----------------------------------------------

  return {
    success: true,
    isOrder: true,
    saved: true,
    orderId,
    needsReview: Boolean(draft.needsReview),
    replySent
  };
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  handleConversation
};
