
// --------------------------------------------------
// WEBHOOK RECEIVE
// --------------------------------------------------

router.post('/', verifySignature, (req, res) => {
  const body = req.body || {};

  // Incoming webhook diagnostic
  console.log('[FACEBOOK WEBHOOK EVENT RECEIVED]', {
    object: body.object || null,
    entries: Array.isArray(body.entry)
      ? body.entry.length
      : 0,

    fields: (body.entry || []).flatMap(entry =>
      (entry.changes || []).map(change => change.field)
    ),

    messagingEvents: (body.entry || []).reduce(
      (total, entry) =>
        total + (entry.messaging || []).length,
      0
    ),
  });

  // Meta-কে দ্রুত HTTP 200 response দিতে হবে।
  res.sendStatus(200);

  if (body.object !== 'page') {
    console.log(
      '[FACEBOOK WEBHOOK] Ignored non-page event.'
    );
    return;
  }

  for (const entry of body.entry || []) {
    const pageId = String(entry.id || '');

    if (!pageId) continue;

    // ----------------------------------------------
    // MESSENGER EVENTS
    // ----------------------------------------------

    for (const event of entry.messaging || []) {
      handle(pageId, event).catch((error) => {
        console.error(
          '[FACEBOOK WEBHOOK MESSAGING]',
          error.message
        );
      });
    }

    // ----------------------------------------------
    // PAGE FEED / COMMENT EVENTS
    // ----------------------------------------------

    for (const change of entry.changes || []) {
      console.log('[FACEBOOK FEED CHANGE RECEIVED]', {
        pageId,
        field: change.field,
        item: change.value?.item || null,
        verb: change.value?.verb || null,
        commentId: change.value?.comment_id || null,
        postId: change.value?.post_id || null,
      });

      if (change.field !== 'feed') continue;

      const value = change.value || {};

      handleComment(pageId, value).catch((error) => {
        console.error(
          '[FACEBOOK WEBHOOK COMMENT]',
          error.message
        );
      });
    }
  }
});
