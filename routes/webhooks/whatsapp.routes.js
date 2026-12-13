const router = require('express').Router();
const verifySignature = require('../../middleware/verifySignature');
const { addMessage } = require('../../services/conversation.service');
const { imageFromMediaId } = require('../../services/channels/whatsapp.service');

router.get('/', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === process.env.VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

router.post('/', verifySignature, (req, res) => {
  res.sendStatus(200);
  if (req.body.object !== 'whatsapp_business_account') return;

  for (const entry of req.body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const name = value.contacts?.[0]?.profile?.name || '';
      for (const msg of value.messages || []) {
        handle(msg, name).catch((e) => console.error('[whatsapp]', e.message));
      }
    }
  }
});

async function handle(msg, senderName) {
  let text = '';
  const images = [];

  if (msg.type === 'text') text = msg.text?.body || '';
  else if (msg.type === 'image') {
    text = msg.image?.caption || '';
    try { images.push(await imageFromMediaId(msg.image.id)); } catch (e) { console.error('[wa image]', e.message); }
  } else return; // voice, video ekhon bad

  addMessage({ source: 'whatsapp', senderId: msg.from, senderName, messageId: msg.id, text, images });
}

module.exports = router;
