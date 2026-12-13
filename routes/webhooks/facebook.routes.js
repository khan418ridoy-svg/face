const router = require('express').Router();
const verifySignature = require('../../middleware/verifySignature');
const { handleIncoming, markHandover } = require('../../services/bot/botEngine.service');
const { toBase64 } = require('../../services/channels/media');

router.get('/', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === process.env.VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

router.post('/', verifySignature, (req, res) => {
  res.sendStatus(200); // Meta-ke ekhuni 200 dite hobe, kaj pore
  if (req.body.object !== 'page') return;

  for (const entry of req.body.entry || []) {
    for (const ev of entry.messaging || []) {
      handle(entry.id, ev).catch((e) => console.error('[facebook]', e.message));
    }
  }
});

async function handle(pageId, ev) {
  const m = ev.message;

  // echo: Page theke pathano message. Bot-er na hole manush reply diyeche -> handover
  if (m?.is_echo) {
    if (ev.recipient?.id) await markHandover(pageId, ev.recipient.id, { metadata: m.metadata, app_id: m.app_id });
    return;
  }
  if (!m && !ev.postback) return;

  const images = [];
  for (const a of m?.attachments || []) {
    if (a.type !== 'image' || !a.payload?.url) continue;
    try { images.push(await toBase64(a.payload.url)); } catch (e) { console.error('[fb image]', e.message); }
  }

  await handleIncoming({
    pageId,
    psid: ev.sender.id,
    text: m?.text || '',
    payload: m?.quick_reply?.payload || ev.postback?.payload || '',
    mid: m?.mid,
    images,
  });
}

module.exports = router;
