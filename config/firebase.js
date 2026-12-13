const admin = require('firebase-admin');

if (!admin.apps.length) {
  const cred = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (cred.private_key) cred.private_key = cred.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(cred) });
}

module.exports = admin.firestore();
