const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_VERSION || 'v21.0'}`;

async function call(token, body) {
  const res = await fetch(`${GRAPH}/me/messages?access_token=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const raw = await res.text();
    let code;
    try { code = JSON.parse(raw).error?.code; } catch (_) { /* ignore */ }
    const err = new Error('FB send fail: ' + res.status + ' ' + raw.slice(0, 200));
    err.code = code; // 190 = token invalid/expired
    throw err;
  }
}

const quick = (qr) => qr.length
  ? { quick_replies: qr.slice(0, 13).map((q) => ({ content_type: 'text', title: q.title.slice(0, 20), payload: q.payload })) }
  : {};

// mark_seen / typing_on / typing_off
const sendAction = (token, psid, action) => call(token, { recipient: { id: psid }, sender_action: action });

// metadata:'BOT' diye bot-er nijer message chena jay (echo-te ashe)
const sendMessage = (token, psid, text, qr = []) =>
  call(token, { recipient: { id: psid }, messaging_type: 'RESPONSE', message: { text: String(text).slice(0, 1990), metadata: 'BOT', ...quick(qr) } });

// product card (carousel). cards: [{sku,title,subtitle,image}]
const sendCarousel = (token, psid, cards, qr = []) =>
  call(token, {
    recipient: { id: psid },
    messaging_type: 'RESPONSE',
    message: {
      metadata: 'BOT',
      attachment: {
        type: 'template',
        payload: {
          template_type: 'generic',
          elements: cards.slice(0, 10).map((c) => ({
            title: c.title,
            subtitle: c.subtitle,
            ...(c.image ? { image_url: c.image } : {}),
            buttons: [{ type: 'postback', title: '🛒 অর্ডার করব', payload: 'ORDER:' + c.sku }],
          })),
        },
      },
      ...quick(qr),
    },
  });

const sendText = (psid, text, token = process.env.FB_PAGE_ACCESS_TOKEN) => sendMessage(token, psid, text);

module.exports = { sendAction, sendMessage, sendCarousel, sendText };
