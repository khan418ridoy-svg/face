
'use strict';

require('dotenv').config();

const express = require('express');

const app = express();

// --------------------------------------------------
// JSON BODY + META WEBHOOK RAW BODY
// --------------------------------------------------

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// --------------------------------------------------
// PUBLIC FIREBASE / META CONFIG
// --------------------------------------------------

app.get('/config.js', (_req, res) => {
  let fbc = {};

  try {
    fbc = JSON.parse(
      process.env.FIREBASE_WEB_CONFIG || '{}'
    );
  } catch (_) {
    // Invalid config হলে empty object থাকবে।
  }

  res.type('js').send(
    'window.APP_CONFIG=' +
    JSON.stringify({
      firebase: fbc,
      metaAppId: process.env.META_APP_ID || '',
      graphVersion: process.env.GRAPH_VERSION || 'v21.0',
      loginConfigId:
        process.env.META_LOGIN_CONFIG_ID || '',
    }) +
    ';'
  );
});

// --------------------------------------------------
// STATIC FILES
// --------------------------------------------------

app.use(express.static('public'));

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get('/health', (_req, res) => {
  res.send('Nishat order server OK');
});

// --------------------------------------------------
// INTERNAL ORDER STATUS NOTIFICATION
// --------------------------------------------------

app.use(
  '/internal/order-status-notification',
  require('./routes/internal/orderStatusNotification.routes')
);

// --------------------------------------------------
// INTERNAL ORDER MESSENGER INBOX
// --------------------------------------------------

app.use(
  '/internal/order-messenger-inbox',
  require('./routes/internal/orderMessengerInbox.routes')
);

// --------------------------------------------------
// FACEBOOK WEBHOOK
// --------------------------------------------------

app.use(
  '/webhook/facebook',
  require('./routes/webhooks/facebook.routes')
);

// --------------------------------------------------
// WHATSAPP WEBHOOK
// --------------------------------------------------

app.use(
  '/webhook/whatsapp',
  require('./routes/webhooks/whatsapp.routes')
);

// --------------------------------------------------
// AGENT CHAT API
// --------------------------------------------------

app.use(
  '/api/agent',
  require('./routes/agent.routes')
);

// --------------------------------------------------
// EXISTING GENERAL API
// --------------------------------------------------

app.use(
  '/api',
  require('./routes/api.routes')
);

// --------------------------------------------------
// SERVER START
// --------------------------------------------------

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(
    `Order server running on ${PORT}`
  );
});
