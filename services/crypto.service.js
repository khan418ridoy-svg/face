const crypto = require('crypto');

let KEY = null;
function key() {
  if (!process.env.TOKEN_SECRET) return null;
  if (!KEY) KEY = crypto.scryptSync(process.env.TOKEN_SECRET, 'nishat-bot', 32);
  return KEY;
}

// Page token Firestore-e encrypt kore rakhe (TOKEN_SECRET .env-e dile)
function encrypt(text) {
  const k = key();
  if (!k || !text) return text;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['enc', 'v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

function decrypt(val) {
  if (!val || !String(val).startsWith('enc:v1:')) return val;
  const k = key();
  if (!k) throw new Error('TOKEN_SECRET .env-e nai, token decrypt hobe na');
  const [, , iv, tag, data] = String(val).split(':');
  const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
