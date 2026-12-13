const crypto = require('crypto');

// Meta-r pathano X-Hub-Signature-256 check kore (fake request thekay)
module.exports = function verifySignature(req, res, next) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return next(); // secret na dile check hobe na (shudhu test-er jonno)

  const sig = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex');

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
  next();
};
