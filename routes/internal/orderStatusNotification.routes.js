
'use strict';

const router = require('express').Router();

const { getPageConfig } = require('../../services/bot/pages.service');
const { sendMessage } = require('../../services/channels/facebook.service');

const ALLOWED_STATUSES = new Set([
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
  'returned',
  'exchange',
]);

function safeText(value, max = 150) {
  return String(value || '').trim().slice(0, max);
}

function createStatusMessage({
  pageName,
  name,
  orderId,
  status,
  total,
}) {
  const customer = name ? `${name} ভাই/আপু` : 'প্রিয় গ্রাহক';

  const messages = {
    pending:
      'আপনার অর্ডারটি গ্রহণ করা হয়েছে। আমরা শিগগিরই এটি যাচাই করব।',

    confirmed:
      'আপনার অর্ডারটি নিশ্চিত করা হয়েছে। ধন্যবাদ আমাদের সঙ্গে থাকার জন্য।',

    processing:
      'আপনার অর্ডারটি প্রস্তুত করা হচ্ছে। প্রস্তুত হলে পরবর্তী আপডেট জানানো হবে।',

    shipped:
      'আপনার অর্ডারটি কুরিয়ারে পাঠানো হয়েছে। ডেলিভারি সম্পন্ন হলে জানানো হবে।',

    delivered:
      'আপনার অর্ডারটি ডেলিভারি সম্পন্ন হয়েছে।',

    cancelled:
      'আপনার অর্ডারটি বাতিল করা হয়েছে। কোনো সহযোগিতা প্রয়োজন হলে আমাদের ইনবক্সে জানাবেন।',

    returned:
      'আপনার অর্ডারটি ফেরত (Return) সংক্রান্ত আপডেট করা হয়েছে। বিস্তারিত জানতে আমাদের ইনবক্সে যোগাযোগ করুন।',

    exchange:
      'আপনার অর্ডারটি পরিবর্তন (Exchange) সংক্রান্ত আপডেট করা হয়েছে। বিস্তারিত জানতে আমাদের ইনবক্সে যোগাযোগ করুন।',
  };

  const amount = Number(total);

  return [
    safeText(pageName, 100) || 'Nishat Fashion',
    '',
    `আসসালামু আলাইকুম ${customer}।`,
    `আপনার অর্ডার: ${orderId}`,
    `বর্তমান অবস্থা: ${status}`,
    messages[status],
    Number.isFinite(amount) && amount > 0
      ? `অর্ডারের মোট: ৳${amount.toLocaleString('en-BD')}`
      : '',
    '',
    'Nishat Fashion-এর সঙ্গে থাকার জন্য ধন্যবাদ।',
  ]
    .filter(Boolean)
    .join('\n');
}

router.post('/', async (req, res) => {
  try {
    const configuredSecret = process.env.ORDER_STATUS_WEBHOOK_SECRET;
    const receivedSecret = req.get('x-order-status-secret');

    if (
      !configuredSecret ||
      !receivedSecret ||
      receivedSecret !== configuredSecret
    ) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized request.',
      });
    }

    const pageId = safeText(req.body?.pageId, 100);
    const psid = safeText(req.body?.psid, 150);
    const orderId = safeText(req.body?.orderId, 100);
    const status = safeText(req.body?.status, 30).toLowerCase();
    const name = safeText(req.body?.customerName, 100);
    const total = req.body?.total;

    if (!pageId || !psid || !orderId || !status) {
      return res.status(400).json({
        success: false,
        error: 'pageId, psid, orderId এবং status প্রয়োজন।',
      });
    }

    if (!ALLOWED_STATUSES.has(status)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid order status.',
      });
    }

    const page = await getPageConfig(pageId);

    if (!page?.accessToken || page.active === false || page.tokenInvalid) {
      return res.status(400).json({
        success: false,
        error: 'Facebook Page inactive অথবা access token পাওয়া যায়নি।',
      });
    }

    const message = createStatusMessage({
      pageName: page.name || pageId,
      name,
      orderId,
      status,
      total,
    });

    await sendMessage(page.accessToken, psid, message);

    return res.json({
      success: true,
      message: 'Messenger notification পাঠানো হয়েছে।',
      orderId,
      status,
      pageName: page.name || pageId,
    });
  } catch (error) {
    console.error('[ORDER STATUS NOTIFICATION]', error.message);

    return res.status(502).json({
      success: false,
      error: 'Messenger notification পাঠানো যায়নি।',
    });
  }
});

module.exports = router;
