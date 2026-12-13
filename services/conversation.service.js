const { handleConversation } = require('./order/orderPipeline.service');

const WAIT = (Number(process.env.BUFFER_SECONDS) || 45) * 1000;
const buffers = new Map(); // "source:senderId" -> jomano message
const seen = new Map(); // messageId -> time (Meta retry-r duplicate thekay)

function isDuplicate(id) {
  if (!id) return false;
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 10 * 60 * 1000) seen.delete(k);
  if (seen.has(id)) return true;
  seen.set(id, now);
  return false;
}

// customer protita message alada pathay; shesh message-er WAIT por shob jomiye process hobe
function addMessage({ source, senderId, senderName = '', messageId, text = '', images = [] }) {
  if (isDuplicate(messageId)) return;

  const key = `${source}:${senderId}`;
  let b = buffers.get(key);
  if (!b) {
    b = { source, senderId, senderName, texts: [], images: [], timer: null };
    buffers.set(key, b);
  }
  if (text) b.texts.push(text);
  b.images = [...b.images, ...images].slice(-3);
  if (senderName) b.senderName = senderName;

  clearTimeout(b.timer);
  b.timer = setTimeout(() => flush(key), WAIT);
}

async function flush(key) {
  const b = buffers.get(key);
  if (!b) return;
  buffers.delete(key);
  try {
    await handleConversation({
      source: b.source,
      senderId: b.senderId,
      senderName: b.senderName,
      text: b.texts.join('\n'),
      images: b.images,
    });
  } catch (err) {
    console.error('[conversation]', key, err.message);
  }
}

module.exports = { addMessage };
