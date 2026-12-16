
'use strict';

const router = require('express').Router();
const admin = require('firebase-admin');

require('../config/firebase');

const gemini = require('../services/ai/gemini.service');

const {
  handleIncoming
} = require('../services/bot/botEngine.service');

const {
  getPageConfig,
  listPages,
  savePage,
  deletePage
} = require('../services/bot/pages.service');

const {
  resetSession,
  listHandoverSessions,
  resumeAI
} = require('../services/bot/session.service');

const {
  ensureFresh,
  peekCollections,
  refreshNow,
  cacheInfo
} = require('../services/products.service');

const meta = require('../services/meta.service');
const trace = require('../services/bot/trace.service');
const facebookPostMapRoutes = require('./facebookPostMap.routes');
const facebookProductPostsRoutes = require('./facebookProductPosts.routes');

// --------------------------------------------------
// CUSTOMER PROFILE CACHE
// --------------------------------------------------

const customerProfileCache = new Map();

const CUSTOMER_PROFILE_TTL = 12 * 60 * 60 * 1000;
const CUSTOMER_PROFILE_FAIL_TTL = 2 * 60 * 1000;

async function getCustomerProfile(pageId, psid) {
  const cacheKey = `${pageId}:${psid}`;
  const cached = customerProfileCache.get(cacheKey);

  if (cached && Date.now() < cached.expiresAt) {
    return cached.profile;
  }

  try {
    const page = await getPageConfig(pageId);

    if (!page?.accessToken) {
      throw new Error('Page access token পাওয়া যায়নি।');
    }

    const graphVersion = process.env.GRAPH_VERSION || 'v21.0';

    const url = new URL(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(psid)}`
    );

    url.searchParams.set('fields', 'first_name,last_name');
    url.searchParams.set('access_token', page.accessToken);

    const response = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(8000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        data.error?.message || `Facebook API error: ${response.status}`
      );
    }

    const firstName = String(data.first_name || '').trim();
    const lastName = String(data.last_name || '').trim();

    const name = [firstName, lastName]
      .filter(Boolean)
      .join(' ')
      .trim();

    const profile = name
      ? { name }
      : null;

    customerProfileCache.set(cacheKey, {
      profile,
      expiresAt: Date.now() + (
        profile
          ? CUSTOMER_PROFILE_TTL
          : CUSTOMER_PROFILE_FAIL_TTL
      )
    });

    return profile;

  } catch (error) {
    console.warn(
      '[AGENT CUSTOMER PROFILE]',
      pageId,
      psid,
      error.message
    );

    customerProfileCache.set(cacheKey, {
      profile: null,
      expiresAt: Date.now() + CUSTOMER_PROFILE_FAIL_TTL
    });

    return null;
  }
}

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
      error: 'আগে লগইন করুন'
    });
  }

  const allowedEmails = (
    process.env.ADMIN_EMAILS || ''
  )
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean);

  if (!allowedEmails.length) {
    return res.status(503).json({
      success: false,
      error: '.env-এ ADMIN_EMAILS সেট করুন'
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
        error: 'এই ইমেইলের অ্যাক্সেস নেই'
      });
    }

    req.user = decoded;

    next();

  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'লগইন মেয়াদ শেষ, আবার লগইন করুন'
    });
  }
});



// --------------------------------------------------
// FACEBOOK POST → PRODUCT MAPPING
// --------------------------------------------------

router.use(
  '/facebook-post-maps',
  facebookPostMapRoutes
);


// --------------------------------------------------
// FACEBOOK PRODUCT POSTS
// --------------------------------------------------

router.use(
  '/facebook-product-posts',
  facebookProductPostsRoutes
);
// --------------------------------------------------
// RESPONSE HELPERS
// --------------------------------------------------

function wrap(fn) {
  return async (req, res) => {
    try {
      const result = await fn(req);

      return res.json({
        success: true,
        ...(
          result && typeof result === 'object'
            ? result
            : { data: result }
        )
      });

    } catch (error) {
      console.error('[API]', error.message);

      return res.status(400).json({
        success: false,
        error: error.message
      });
    }
  };
}

function validateAgentId(value, label) {
  const id = String(value || '').trim();

  if (!id) {
    throw new Error(`${label} প্রয়োজন।`);
  }

  if (id.length > 200) {
    throw new Error(`${label} সঠিক নয়।`);
  }

  return id;
}

// --------------------------------------------------
// GEMINI STATUS
// --------------------------------------------------

router.get(
  '/gemini/status',
  wrap(async () => {
    const status = gemini.getGeminiStatus();

    return {
      gemini: {
        configured: status.configured,
        totalKeys: status.totalKeys,
        preferredModels: status.preferredModels,
        discoveredModels: status.discoveredModels,
        modelCacheAge: status.modelCacheAge,
        settings: status.settings
      }
    };
  })
);

// --------------------------------------------------
// GEMINI KEY VALIDATION
// --------------------------------------------------

router.post(
  '/gemini/validate',
  wrap(async () => {
    const keys = gemini.getKeys();

    if (!keys.length) {
      throw new Error(
        'GEMINI_API_KEYS অথবা GEMINI_API_KEY .env-এ পাওয়া যায়নি।'
      );
    }

    const result = await gemini.validateApiKeys(keys);

    return {
      validation: {
        totalKeys: result.totalKeys,
        validCount: result.validKeys.length,
        invalidCount: result.invalidKeys.length,
        invalidKeyNumbers: result.invalidKeys,
        success: result.validKeys.length > 0
      }
    };
  })
);

// --------------------------------------------------
// GEMINI CONNECTION TEST
// --------------------------------------------------

router.post(
  '/gemini/test',
  wrap(async (req) => {
    const prompt = String(
      req.body?.prompt || 'Reply with a short JSON greeting.'
    ).trim();

    if (!prompt) {
      throw new Error('Test prompt খালি রাখা যাবে না।');
    }

    if (prompt.length > 1000) {
      throw new Error('Test prompt সর্বোচ্চ 1000 characters হতে পারবে।');
    }

    const systemText = `
You are a Gemini API connection tester.

Return only valid JSON.

Schema:
{
  "success": true,
  "message": "short response"
}
`;

    const result = await gemini.generateJSON(
      [
        {
          text: prompt
        }
      ],
      systemText,
      {
        timeoutMs: 30000,
        maxAttempts: 3
      }
    );

    return {
      test: {
        success: true,
        model: result.model,
        attempts: result.attempts,
        finishReason: result.finishReason,
        response: result.json
      }
    };
  })
);

// --------------------------------------------------
// BOT LOGS
// --------------------------------------------------

router.get('/logs', (_req, res) => {
  return res.json({
    success: true,
    logs: trace.logs
  });
});

// --------------------------------------------------
// PRODUCT CACHE
// --------------------------------------------------

router.get('/cache', (_req, res) => {
  return res.json({
    success: true,
    cache: cacheInfo()
  });
});

router.post(
  '/cache/refresh',
  wrap(async () => {
    await refreshNow();

    return {
      cache: cacheInfo()
    };
  })
);

// --------------------------------------------------
// COLLECTIONS
// --------------------------------------------------

router.get(
  '/collections',
  wrap(async () => {
    await ensureFresh({
      sessionActive: false
    });

    return {
      collections: peekCollections()
    };
  })
);

// --------------------------------------------------
// META CONNECTION
// --------------------------------------------------

router.post(
  '/meta/connect',
  wrap(async (req) => {
    const accessToken = req.body?.accessToken;

    if (!accessToken) {
      throw new Error('Meta access token প্রয়োজন।');
    }

    return await meta.connect(accessToken);
  })
);

// --------------------------------------------------
// FACEBOOK PAGES
// --------------------------------------------------

router.get(
  '/pages',
  wrap(async () => {
    return {
      pages: await listPages()
    };
  })
);

router.post(
  '/pages/:id/settings',
  wrap(async (req) => {
    const {
      active,
      mode,
      collectionIds
    } = req.body || {};

    await savePage(req.params.id, {
      active: active !== false,

      mode: mode === 'selected'
        ? 'selected'
        : 'all',

      collectionIds: Array.isArray(collectionIds)
        ? collectionIds.map(String)
        : []
    });

    return {
      ok: true
    };
  })
);

router.post(
  '/pages/:id/subscribe',
  wrap(async (req) => {
    const cfg = await getPageConfig(
      req.params.id
    );

    if (!cfg?.accessToken) {
      throw new Error(
        'এই Page-এর token নেই, আবার Meta login দিন।'
      );
    }

    await meta.subscribe(
      req.params.id,
      cfg.accessToken
    );

    await savePage(req.params.id, {
      subscribed: true,
      subscribeError: ''
    });

    return {
      ok: true
    };
  })
);

router.delete(
  '/pages/:id',
  wrap(async (req) => {
    await deletePage(req.params.id);

    return {
      ok: true
    };
  })
);

// --------------------------------------------------
// AGENT INBOX - HANDOVER CONVERSATIONS
// --------------------------------------------------

router.get(
  '/agent/conversations',
  wrap(async (req) => {
    const pageId = req.query.pageId
      ? validateAgentId(req.query.pageId, 'Page ID')
      : '';

    const conversations = await listHandoverSessions(pageId);

    const enrichedConversations = await Promise.all(
      conversations.map(async (item) => {
        const profile = await getCustomerProfile(
          item.pageId,
          item.psid
        );

        return {
          pageId: item.pageId,
          psid: item.psid,
          customerName: profile?.name || '',
          handoverAt: item.handoverAt,
          updatedAt: item.updatedAt
        };
      })
    );

    return {
      conversations: enrichedConversations,
      total: enrichedConversations.length
    };
  })
);

// --------------------------------------------------
// AGENT INBOX - RESUME AI FOR CUSTOMER
// --------------------------------------------------

router.post(
  '/agent/conversations/:pageId/:psid/resume',
  wrap(async (req) => {
    const pageId = validateAgentId(
      req.params.pageId,
      'Page ID'
    );

    const psid = validateAgentId(
      req.params.psid,
      'Customer ID'
    );

    const result = await resumeAI(
      pageId,
      psid
    );

    return {
      message: 'এই কাস্টমারের জন্য AI আবার চালু হয়েছে।',
      ...result
    };
  })
);

// --------------------------------------------------
// FACEBOOK BOT TEST
// --------------------------------------------------

router.post(
  '/test',
  wrap(async (req) => {
    const {
      text = '',
      payload = '',
      pageId = '',
      reset = false
    } = req.body || {};

    const key = 'test-' + (pageId || 'default');

    if (reset) {
      await resetSession(
        key,
        'tester'
      );

      return {
        reply: 'Reset হয়েছে',
        quickReplies: [],
        cards: []
      };
    }

    const real = pageId
      ? await getPageConfig(pageId)
      : null;

    const cfg = {
      pageId: key,
      mode: real?.mode || 'all',
      collectionIds: real?.collectionIds || [],
      accessToken: '',
      active: true
    };

    const result = await handleIncoming({
      pageId: key,
      psid: 'tester',
      text: String(text),
      payload: String(payload),
      dry: true,
      cfg
    });

    return result || {
      reply: '',
      quickReplies: [],
      cards: []
    };
  })
);

// --------------------------------------------------
// EXPORT
// --------------------------------------------------

module.exports = router;
