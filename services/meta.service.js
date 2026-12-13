// Meta login theke ashe short token -> long token -> sob Page-er Page token -> Firestore
const { upsertConnected, savePage } = require('./bot/pages.service');

const GRAPH = () => `https://graph.facebook.com/${process.env.GRAPH_VERSION || 'v21.0'}`;

async function gget(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || 'Meta error ' + r.status);
  return j;
}

async function gpost(url, params) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || 'Meta error ' + r.status);
  return j;
}

async function exchange(shortToken) {
  const qs = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    fb_exchange_token: shortToken,
  });
  return (await gget(`${GRAPH()}/oauth/access_token?${qs}`)).access_token;
}

async function fetchPages(longToken) {
  const qs = new URLSearchParams({ fields: 'id,name,access_token,picture{url}', limit: '100', access_token: longToken });
  let url = `${GRAPH()}/me/accounts?${qs}`;
  const pages = [];
  while (url) {
    const j = await gget(url);
    pages.push(...(j.data || []));
    url = j.paging?.next || null;
  }
  return pages;
}

// Page-ke ei app-er webhook-e jora + Get Started button
async function subscribe(pageId, token) {
  await gpost(`${GRAPH()}/${pageId}/subscribed_apps`, {
    subscribed_fields: 'messages,messaging_postbacks,message_echoes',
    access_token: token,
  });
  await gpost(`${GRAPH()}/me/messenger_profile`, {
    get_started: JSON.stringify({ payload: 'GET_STARTED' }),
    access_token: token,
  }).catch(() => {});
}

async function connect(shortToken) {
  if (!shortToken) throw new Error('Meta token paoa jayni');
  if (!process.env.META_APP_ID || !process.env.META_APP_SECRET) throw new Error('.env-e META_APP_ID ar META_APP_SECRET dite hobe');

  const longToken = await exchange(shortToken); // user token ~60 din
  const pages = await fetchPages(longToken); // ei theke paoa Page token kokhono expire hoy na

  const result = [];
  for (const p of pages) {
    if (!p.access_token) continue;
    await upsertConnected(p.id, { name: p.name, accessToken: p.access_token, picture: p.picture?.data?.url });
    let subscribed = false;
    let error = '';
    try { await subscribe(p.id, p.access_token); subscribed = true; } catch (e) { error = e.message; }
    await savePage(p.id, { subscribed, subscribeError: error });
    result.push({ pageId: p.id, name: p.name, subscribed, error });
  }
  return result;
}

module.exports = { connect, subscribe };
