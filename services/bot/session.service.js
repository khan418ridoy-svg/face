const db = require('../../config/firebase');

const blankOrder = () => ({ items: [], name: '', phone: '', address: '', zone: '' });
const blank = () => ({
  order: blankOrder(),
  awaitingConfirm: false,
  history: [],
  handover: { on: false, at: 0 },
  collectionId: null,
  lastActive: 0,
});

const ref = (pageId, psid) => db.collection('botSessions').doc(`${pageId}_${psid}`);

async function loadSession(pageId, psid) {
  const snap = await ref(pageId, psid).get();
  return snap.exists ? { ...blank(), ...snap.data() } : blank();
}

async function saveSession(pageId, psid, session) {
  session.updatedAt = Date.now();
  await ref(pageId, psid).set(session);
}

const resetSession = (pageId, psid) => ref(pageId, psid).set(blank());

module.exports = { blankOrder, loadSession, saveSession, resetSession };
