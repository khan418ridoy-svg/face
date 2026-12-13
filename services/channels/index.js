const fb = require('./facebook.service');
const wa = require('./whatsapp.service');

function sendText(source, to, text) {
  return source === 'facebook' ? fb.sendText(to, text) : wa.sendText(to, text);
}

module.exports = { sendText };
