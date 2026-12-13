const db = require('../../config/firebase');
const { processOrder, saveOrder } = require('./orderAI.service');
const { getProductsFresh } = require('../products.service');
const { sendText } = require('../channels');

const REPLY = 'Apnar order-er message peyechi. Shighroi amra confirm korar jonno jogajog korbo. Dhonnobad!';

// ek customer-er jomano message theke order banay ar Firestore-e save kore
async function handleConversation({ source, senderId, senderName, text, images }) {
  if (!text && !images.length) return;

  const products = await getProductsFresh();
  const draft = await processOrder({ source, text, images, products });
  if (!draft.isOrder) return; // sadharon kotha hole order hobe na

  draft.channel = { senderId, senderName: senderName || '' };
  if (!draft.customer.name && senderName) draft.customer.name = senderName;
  if (source === 'whatsapp' && !draft.customer.phone) draft.customer.phone = senderId;
  draft.rawMessage = text.slice(0, 2000);

  const id = await saveOrder(db, draft);
  console.log(`[order] ${source} ${senderId} -> ${id} (review: ${draft.needsReview})`);

  if (process.env.AUTO_REPLY === 'true') {
    await sendText(source, senderId, REPLY).catch((e) => console.error('[reply]', e.message));
  }
}

module.exports = { handleConversation };
