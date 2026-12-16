
'use strict';

const db = require('../../config/firebase');

// --------------------------------------------------
// HANDOVER CONFIGURATION
// --------------------------------------------------

// .env-এর HANDOVER_HOURS থেকে সময় নিয়ন্ত্রণ হবে।
// উদাহরণ: HANDOVER_HOURS=7 হলে ৭ ঘণ্টা।

const HANDOVER_HOURS = Number(process.env.HANDOVER_HOURS);

const HANDOVER_TTL_MS =
  (
    Number.isFinite(HANDOVER_HOURS) && HANDOVER_HOURS > 0
      ? HANDOVER_HOURS
      : 6
  ) * 60 * 60 * 1000;

// --------------------------------------------------
// DEFAULT SESSION
// --------------------------------------------------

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

// --------------------------------------------------
// FIRESTORE REFERENCE
// --------------------------------------------------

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

    // .env-এ নির্ধারিত সময় শেষ হলে Handover বন্ধ হবে।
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

  // সর্বশেষ Handover আগে দেখাবে।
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
  HANDOVER_HOURS,
};
