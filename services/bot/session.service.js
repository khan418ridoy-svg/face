
'use strict';

const db = require('../../config/firebase');

const HANDOVER_TTL_MS = 6 * 60 * 60 * 1000;

const blankOrder = () => ({
  items: [],
  name: '',
  phone: '',
  address: '',
  zone: '',
});

const blank = () => ({
  order: blankOrder(),
  awaitingConfirm: false,
  history: [],

  handover: {
    on: false,
    at: 0,
  },

  collectionId: null,
  lastActive: 0,
});

const ref = (pageId, psid) =>
  db.collection('botSessions').doc(`${pageId}_${psid}`);

// --------------------------------------------------
// LOAD SESSION
// --------------------------------------------------

async function loadSession(pageId, psid) {
  const snap = await ref(pageId, psid).get();

  if (!snap.exists) {
    return blank();
  }

  const data = snap.data() || {};

  return {
    ...blank(),
    ...data,

    order: {
      ...blankOrder(),
      ...(data.order || {}),
    },

    handover: {
      on: Boolean(data.handover?.on),
      at: Number(data.handover?.at || 0),
    },
  };
}

// --------------------------------------------------
// SAVE SESSION
// --------------------------------------------------

async function saveSession(pageId, psid, session) {
  session.updatedAt = Date.now();

  await ref(pageId, psid).set(session);
}

// --------------------------------------------------
// RESET SESSION
// --------------------------------------------------

async function resetSession(pageId, psid) {
  await ref(pageId, psid).set(blank());
}

// --------------------------------------------------
// LIST ACTIVE HUMAN HANDOVERS
// --------------------------------------------------

async function listHandoverSessions(pageId = '') {
  const snap = await db
    .collection('botSessions')
    .where('handover.on', '==', true)
    .get();

  const now = Date.now();
  const results = [];

  for (const doc of snap.docs) {
    const id = doc.id;
    const separator = id.lastIndexOf('_');

    if (separator === -1) continue;

    const sessionPageId = id.slice(0, separator);
    const psid = id.slice(separator + 1);

    // Test conversation Agent Inbox-এ দেখাব না।
    if (sessionPageId.startsWith('test-')) continue;

    // নির্দিষ্ট Page-এর Session চাইলে।
    if (
      pageId &&
      String(sessionPageId) !== String(pageId)
    ) {
      continue;
    }

    const session = {
      ...blank(),
      ...(doc.data() || {}),
    };

    const handoverAt = Number(
      session.handover?.at || 0
    );

    // ৬ ঘণ্টা শেষ হলে Handover স্বয়ংক্রিয়ভাবে বন্ধ।
    if (
      !handoverAt ||
      now - handoverAt >= HANDOVER_TTL_MS
    ) {
      session.handover = {
        on: false,
        at: 0,
      };

      session.updatedAt = now;

      await doc.ref.set(session);

      continue;
    }

    results.push({
      pageId: sessionPageId,
      psid,
      handoverAt,
      updatedAt: Number(session.updatedAt || 0),
      session,
    });
  }

  results.sort(
    (a, b) => b.handoverAt - a.handoverAt
  );

  return results;
}

// --------------------------------------------------
// AGENT MANUALLY RESUMES AI
// --------------------------------------------------

async function resumeAI(pageId, psid) {
  if (!pageId || !psid) {
    throw new Error(
      'Page ID এবং Customer ID প্রয়োজন।'
    );
  }

  const session = await loadSession(pageId, psid);

  session.handover = {
    on: false,
    at: 0,
  };

  await saveSession(pageId, psid, session);

  return {
    success: true,
    pageId,
    psid,
    aiEnabled: true,
  };
}

// --------------------------------------------------
// EXPORT
// --------------------------------------------------

module.exports = {
  blankOrder,
  loadSession,
  saveSession,
  resetSession,

  listHandoverSessions,
  resumeAI,

  HANDOVER_TTL_MS,
};
