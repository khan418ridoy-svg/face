
'use strict';

const router = require('express').Router();
const admin = require('firebase-admin');

require('../config/firebase');

const {
  getPageConfig,
} = require('../services/bot/pages.service');

const {
  loadSession,
  saveSession,
  resumeAI,
  HANDOVER_TTL_MS,
} = require('../services/bot/session.service');

const {
  saveMessage,
  listConversations,
  getMessages,
  markConversationRead,
} = require('../services/agent/agentChat.service');

// --------------------------------------------------
// ADMIN AUTHENTICATION
// --------------------------------------------------

router.use(async (req, res, next) => {
  const header = req.get('authorization') || '';

  const token = header.startsWith('Bearer ')
    ? header.slice(7)
    : '';

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'আগে লগইন করুন।',
    });
  }

  const allowedEmails = (
    process.env.ADMIN_EMAILS || ''
  )
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);

  if (!allowedEmails.length) {
    return res.status(503).json({
      success: false,
      error: '.env-এ ADMIN_EMAILS সেট করুন।',
    });
  }

  try {
    const decoded = await admin
      .auth()
      .verifyIdToken(token);

    const email = String(
      decoded.email || ''
    ).toLowerCase();

    if (!email || !allowedEmails.includes(email)) {
      return res.status(403).json({
        success: false,
        error: 'এই ইমেইলের অ্যাক্সেস নেই।',
      });
    }

    req.user = decoded;
    next();

  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'লগইন মেয়াদ শেষ, আবার লগইন করুন।',
    });
  }
});

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function validateId(value, label) {
  const id = String(value || '').trim();

  if (!id || id.length > 200) {
    throw new Error(`${label} সঠিক নয়।`);
  }

  return id;
}

function handleError(res, error) {
  console.error('[AGENT API]', error.message);

  return res.status(400).json({
    success: false,
    error: error.message || 'Request ব্যর্থ হয়েছে।',
  });
}

// --------------------------------------------------
// GET CONVERSATIONS WITH REAL AI STATUS
// --------------------------------------------------

router.get('/conversations', async (req, res) => {
  try {
    const pageId = req.query.pageId
      ? validateId(req.query.pageId, 'Page ID')
      : '';

    const limit = Math.min(
      Math.max(Number(req.query.limit) || 100, 1),
      200
    );

    const conversations = await listConversations({
      pageId,
      limit,
    });

    // প্রতিটি Customer-এর botSessions থেকে AI Status আনুন।
    const enriched = await Promise.all(
      conversations.map(async (item) => {
        const session = await loadSession(
          item.pageId,
          item.psid
        );

        const handoverAt = Number(
          session.handover?.at || 0
        );

        const stillPaused =
          session.handover?.on === true &&
          handoverAt > 0 &&
          Date.now() - handoverAt < HANDOVER_TTL_MS;

        return {
          ...item,

          handover: {
            on: stillPaused,
            at: stillPaused ? handoverAt : 0,
          },

          handoverAt: stillPaused ? handoverAt : 0,
          aiPaused: stillPaused,
        };
      })
    );

    return res.json({
      success: true,
      conversations: enriched,
      total: enriched.length,
    });

  } catch (error) {
    return handleError(res, error);
  }
});

// --------------------------------------------------
// GET CUSTOMER MESSAGE HISTORY
// --------------------------------------------------

router.get(
  '/conversations/:pageId/:psid/messages',
  async (req, res) => {
    try {
      const pageId = validateId(
        req.params.pageId,
        'Page ID'
      );

      const psid = validateId(
        req.params.psid,
        'Customer ID'
      );

      const limit = Math.min(
        Math.max(Number(req.query.limit) || 100, 1),
        200
      );

      const messages = await getMessages({
        pageId,
        psid,
        limit,
      });

      return res.json({
        success: true,
        messages,
        total: messages.length,
      });

    } catch (error) {
      return handleError(res, error);
    }
  }
);

// --------------------------------------------------
// MARK CONVERSATION AS READ
// --------------------------------------------------

router.post(
  '/conversations/:pageId/:psid/read',
  async (req, res) => {
    try {
      const pageId = validateId(
        req.params.pageId,
        'Page ID'
      );

      const psid = validateId(
        req.params.psid,
        'Customer ID'
      );

      await markConversationRead(pageId, psid);

      return res.json({
        success: true,
        message: 'Conversation read হিসেবে চিহ্নিত হয়েছে।',
      });

    } catch (error) {
      return handleError(res, error);
    }
  }
);

// --------------------------------------------------
// SEND AGENT REPLY
// --------------------------------------------------

router.post(
  '/conversations/:pageId/:psid/messages',
  async (req, res) => {
    try {
      const pageId = validateId(
        req.params.pageId,
        'Page ID'
      );

      const psid = validateId(
        req.params.psid,
        'Customer ID'
      );

      const messageText = String(
        req.body?.text || ''
      ).trim();

      if (!messageText) {
        throw new Error('Reply খালি রাখা যাবে না।');
      }

      if (messageText.length > 1990) {
        throw new Error(
          'Reply সর্বোচ্চ 1990 characters হতে পারবে।'
        );
      }

      const page = await getPageConfig(pageId);

      if (!page?.accessToken) {
        throw new Error(
          'Facebook Page access token পাওয়া যায়নি।'
        );
      }

      if (page.active === false) {
        throw new Error(
          'এই Facebook Page বর্তমানে inactive।'
        );
      }

      const graphVersion =
        process.env.GRAPH_VERSION || 'v21.0';

      const url = new URL(
        `https://graph.facebook.com/${graphVersion}/me/messages`
      );

      url.searchParams.set(
        'access_token',
        page.accessToken
      );

      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          recipient: {
            id: psid,
          },
          messaging_type: 'RESPONSE',
          message: {
            text: messageText,
            metadata: 'AGENT',
          },
        }),
        signal: AbortSignal.timeout(12000),
      });

      const result = await response
        .json()
        .catch(() => ({}));

      if (!response.ok || result.error) {
        throw new Error(
          result.error?.message ||
          `Facebook message send failed: ${response.status}`
        );
      }

      const messageId = String(
        result.message_id || ''
      );

      await saveMessage({
        pageId,
        psid,
        messageId,
        direction: 'outbound',
        senderType: 'agent',
        text: messageText,
        agentId: req.user?.uid || req.user?.email || '',
      });

      // Agent reply দিলে AI Pause থাকবে।
      const session = await loadSession(pageId, psid);

      session.handover = {
        on: true,
        at: Date.now(),
      };

      await saveSession(pageId, psid, session);

      return res.json({
        success: true,
        message: 'Reply সফলভাবে পাঠানো হয়েছে।',
        messageId,
        aiPaused: true,
      });

    } catch (error) {
      return handleError(res, error);
    }
  }
);

// --------------------------------------------------
// MANUALLY RESUME AI
// --------------------------------------------------

router.post(
  '/conversations/:pageId/:psid/resume',
  async (req, res) => {
    try {
      const pageId = validateId(
        req.params.pageId,
        'Page ID'
      );

      const psid = validateId(
        req.params.psid,
        'Customer ID'
      );

      const result = await resumeAI(
        pageId,
        psid
      );

      return res.json({
        success: true,
        message: 'এই Customer-এর জন্য AI আবার চালু হয়েছে।',
        ...result,
      });

    } catch (error) {
      return handleError(res, error);
    }
  }
);

module.exports = router;
