
'use strict';

const crypto = require('crypto');

module.exports = function verifySignature(req, res, next) {
  const secret = process.env.META_APP_SECRET;
  const signature = req.get('x-hub-signature-256') || '';
  const rawBody = req.rawBody;

  // --------------------------------------------------
  // 1. SECRET CONFIGURATION CHECK
  // --------------------------------------------------

  // Secret না থাকলে request কখনো allow করা হবে না।
  if (
    typeof secret !== 'string' ||
    !secret.trim()
  ) {
    console.error(
      '[FACEBOOK WEBHOOK SECURITY] META_APP_SECRET is missing.'
    );

    return res.status(503).json({
      success: false,
      error: 'Webhook security is not configured.',
    });
  }

  // --------------------------------------------------
  // 2. SIGNATURE FORMAT CHECK
  // --------------------------------------------------

  // Expected format: sha256=64-character-hex
  const signaturePattern = /^sha256=[a-f0-9]{64}$/i;

  if (
    !signaturePattern.test(signature) ||
    !Buffer.isBuffer(rawBody)
  ) {
    console.warn(
      '[FACEBOOK WEBHOOK SECURITY] Invalid signature or raw body missing.'
    );

    return res.sendStatus(403);
  }

  // --------------------------------------------------
  // 3. GENERATE EXPECTED SIGNATURE
  // --------------------------------------------------

  const expectedSignature =
    'sha256=' +
    crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

  // --------------------------------------------------
  // 4. TIMING-SAFE SIGNATURE COMPARISON
  // --------------------------------------------------

  const receivedBuffer = Buffer.from(signature, 'utf8');
  const expectedBuffer = Buffer.from(
    expectedSignature,
    'utf8'
  );

  const signatureValid =
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(
      receivedBuffer,
      expectedBuffer
    );

  if (!signatureValid) {
    console.warn(
      '[FACEBOOK WEBHOOK SECURITY] Signature verification failed.'
    );

    return res.sendStatus(403);
  }

  // --------------------------------------------------
  // 5. VERIFIED REQUEST
  // --------------------------------------------------

  console.log(
    '[FACEBOOK WEBHOOK SECURITY] Signature verification passed.'
  );

  return next();
};
