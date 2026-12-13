const { toBase64 } = require('./media');

const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_VERSION || 'v21.0'}`;
const auth = () => ({ Authorization: `Bearer ${process.env.WA_TOKEN}` });

async function sendText(to, text) {
  const res = await fetch(`${GRAPH}/${process.env.WA_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth() },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
  });
  if (!res.ok) throw new Error('WA send fail: ' + res.status);
}

// WhatsApp-e image-er shudhu media id ashe; age URL ber korte hoy, tarpor download
async function imageFromMediaId(mediaId) {
  const res = await fetch(`${GRAPH}/${mediaId}`, { headers: auth(), signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('WA media lookup fail: ' + res.status);
  const { url } = await res.json();
  return toBase64(url, auth());
}

module.exports = { sendText, imageFromMediaId };
