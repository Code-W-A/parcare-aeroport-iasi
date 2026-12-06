// Cloud Admin SDK via Firebase CLI login (same pattern as local-cloud.cjs).
const path = require('node:path');
const { createRequire } = require('node:module');
const { initializeApp, applicationDefault, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const SERVICE_ACCOUNT = 'firebase-adminsdk-fbsvc@parcare-aeroport-iasi.iam.gserviceaccount.com';

function initCloudAdmin(projectId) {
  if (getApps().length) return;
  const cli = createRequire(path.resolve(__dirname, '../../../package.json'));
  const auth = cli('firebase-tools/lib/auth');
  const api = cli('firebase-tools/lib/api');
  const account = auth.getGlobalDefaultAccount();
  if (!account) throw new Error('Rulează firebase login pentru proiectul parcare-aeroport-iasi.');
  auth.setActiveAccount({}, account);
  const credential = applicationDefault();
  credential.getAccessToken = async () => {
    const token = await auth.getAccessToken(account.tokens.refresh_token, [
      'https://www.googleapis.com/auth/cloud-platform',
    ]);
    const remainingSeconds = Math.floor((token.expires_at - Date.now()) / 1000);
    if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) {
      throw new Error('Firebase CLI nu a putut reîmprospăta credențialele. Rulează firebase login.');
    }
    return { access_token: token.access_token, expires_in: remainingSeconds };
  };
  initializeApp({ projectId, credential, serviceAccountId: SERVICE_ACCOUNT });
  getFirestore().settings({
    credentials: {
      type: 'authorized_user',
      client_id: api.clientId(),
      client_secret: api.clientSecret(),
      refresh_token: account.tokens.refresh_token,
    },
  });
}

module.exports = { initCloudAdmin };