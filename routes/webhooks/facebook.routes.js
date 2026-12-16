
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
// FACEBOOK WEBHOOK VERIFY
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
// FACEBOOK WEBHOOK RECEIVE
// --------------------------------------------------

router.post('/', verifySignature, (req, res) => {
  // Meta-কে দ্রুত response দিতে হবে।
  res.sendStatus(200);

  if (req.body.object !== 'page') return;

  for (const entry of req.body.entry || []) {
    for (const event of entry.messaging || []) {
      handle(entry.id, event).catch((error) => {
        console.error('[facebook webhook]', error.message);
      });
    }
  }
});

// --------------------------------------------------
// PROCESS EVENT
// --------------------------------------------------

async function handle(pageId, event) {
  const message = event.message;

  // ------------------------------------------------
  // PAGE ECHO: Bot অথবা Agent-এর পাঠানো Message
  // ------------------------------------------------

  if (message?.is_echo) {
    if (event.recipient?.id) {
      await markHandover(
        pageId,
        event.recipient.id,
        {
          metadata: message.metadata,
          app_id: message.app_id,
        }
      );
    }

    return;
  }

  if (!message && !event.postback) return;

  const psid = event.sender?.id;

  if (!psid) return;

  const messageText = String(message?.text || '').trim();

  const messageId = String(message?.mid || '');

  const attachments = message?.attachments || [];

  const images = [];
  const storedAttachments = [];

  // ------------------------------------------------
  // GET CUSTOMER NAME
  // ------------------------------------------------

  let customerName = '';

  try {
    const pageConfig = await getPageConfig(pageId);

    customerName = await getCustomerName(
      pageConfig,
      psid
    );
  } catch (error) {
    console.error(
      '[facebook customer profile]',
      error.message
    );
  }

  // ------------------------------------------------
  // PROCESS IMAGE ATTACHMENTS
  // ------------------------------------------------

  for (const attachment of attachments) {
    const type = attachment.type;
    const url = attachment.payload?.url;

    if (!url) continue;

    if (type === 'image') {
      try {
        images.push(await toBase64(url));

        storedAttachments.push({
          type: 'image',
          url,
          name: 'Customer image',
        });
      } catch (error) {
        console.error(
          '[facebook image]',
          error.message
        );

        // ছবি download ব্যর্থ হলেও URL History-তে থাকবে।
        storedAttachments.push({
          type: 'image',
          url,
          name: 'Customer image',
        });
      }
    } else {
      storedAttachments.push({
        type,
        url,
        name: type,
      });
    }
  }

  // ------------------------------------------------
  // SAVE CUSTOMER MESSAGE
  // ------------------------------------------------

  if (message || event.postback) {
    let storedText = messageText;

    if (!storedText && message?.quick_reply?.payload) {
      storedText = message.quick_reply.payload;
    }

    if (!storedText && event.postback?.payload) {
      storedText = event.postback.payload;
    }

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
          '[agent chat save]',
          error.message
        );
      }
    }
  }

  // ------------------------------------------------
  // SEND TO EXISTING BOT ENGINE
  // ------------------------------------------------

  await handleIncoming({
    pageId,
    psid,
    text: messageText,
    payload:
      message?.quick_reply?.payload ||
      event.postback?.payload ||
      '',
    mid: messageId,
    images,
  });
}

// --------------------------------------------------
// FACEBOOK CUSTOMER PROFILE
// --------------------------------------------------

async function getCustomerName(config, psid) {
  if (!config?.accessToken) return '';

  const graphVersion = process.env.GRAPH_VERSION || 'v21.0';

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

  const data = await response.json();

  if (!response.ok || data.error) {
    throw new Error(
      data.error?.message || 'Facebook profile পাওয়া যায়নি।'
    );
  }

  return String(
    data.name ||
    [data.first_name, data.last_name]
      .filter(Boolean)
      .join(' ')
  ).trim().slice(0, 150);
}

module.exports = router;
