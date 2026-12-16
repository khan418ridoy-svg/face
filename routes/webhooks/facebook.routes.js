
'use strict';

const router = require('express').Router();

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
    const graphVersion =
      process.env.GRAPH_VERSION || 'v21.0';

    const url = new URL(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(psid)}`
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
        data.error?.message || 'Facebook profile পাওয়া যায়নি।'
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

router.post('/', verifySignature, (req, res) => {
  // Meta-কে দ্রুত response দিতে হবে।
  res.sendStatus(200);

  if (req.body.object !== 'page') return;

  for (const entry of req.body.entry || []) {
    for (const event of entry.messaging || []) {
      handle(entry.id, event).catch((error) => {
        console.error(
          '[FACEBOOK WEBHOOK]',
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
// PROCESS WEBHOOK EVENT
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

    // Bot-এর নিজের পাঠানো message চেনার নিয়ম।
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

    // Bot ও Agent উভয়ের message History-তে save হবে।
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

    // Agent reply দিলে ওই Customer-এর AI pause হবে।
    // Bot-এর reply হলে markHandover নিজেই BOT echo বাদ দেবে।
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

module.exports = router;
