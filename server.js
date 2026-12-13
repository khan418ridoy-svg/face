require('dotenv').config();
const express = require('express');

const app = express();

// raw body lagbe Meta signature verify korte
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// dashboard-er public config (secret na)
app.get('/config.js', (_req, res) => {
  let fbc = {};
  try { fbc = JSON.parse(process.env.FIREBASE_WEB_CONFIG || '{}'); } catch (_) { /* ignore */ }
  res.type('js').send('window.APP_CONFIG=' + JSON.stringify({
    firebase: fbc,
    metaAppId: process.env.META_APP_ID || '',
    graphVersion: process.env.GRAPH_VERSION || 'v21.0',
    loginConfigId: process.env.META_LOGIN_CONFIG_ID || '',
  }) + ';');
});

app.use(express.static('public')); // dashboard: / e
app.get('/health', (_req, res) => res.send('Nishat order server OK'));
app.use('/webhook/facebook', require('./routes/webhooks/facebook.routes'));
app.use('/webhook/whatsapp', require('./routes/webhooks/whatsapp.routes'));
app.use('/api', require('./routes/api.routes'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Order server running on ${PORT}`));
