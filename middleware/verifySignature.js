
'use strict';

const crypto = require('crypto');

module.exports = function verifySignature(req, res, next) {
  const secret = process.env.META_APP_SECRET;
  const signature = req.get('x-hub-signature-256') || '';
  const rawBody = req.rawBody;

  console.log('[FACEBOOK WEBHOOK SIGNATURE CHECK]', {
    method: req.method,
    path: req.originalUrl,
    secretConfigured: Boolean(secret),
    signatureReceived: Boolean(signature),
    rawBodyAvailable: Boolean(rawBody),
    rawBodyLength: rawBody?.length || 0,
  });

  // META_APP_SECRET না থাকলে আগের নিয়মেই Request allow হবে।
  if (!secret) {
    console.warn(
      '[FACEBOOK WEBHOOK] META_APP_SECRET is not configured.'
    );

    return next();
  }

  if (!signature || !rawBody) {
    console.error(
      '[FACEBOOK WEBHOOK] Signature or raw body missing.'
    );

    return res.sendStatus(403);
  }

  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  if (
    receivedBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  ) {
    console.error(
      '[FACEBOOK WEBHOOK] Signature verification FAILED.'
    );

    return res.sendStatus(403);
  }

  console.log(
    '[FACEBOOK WEBHOOK] Signature verification PASSED.'
  );

  next();
};
