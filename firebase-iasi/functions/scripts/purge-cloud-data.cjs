// Wipes Firestore and Firebase Auth users in parcare-aeroport-iasi. Irreversible.
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');
const config = require('../../project.json');

(async () => {
  if (process.env.IASI_PURGE_DATA !== 'true') {
    throw new Error('Set IASI_PURGE_DATA=true to confirm cloud data deletion.');
  }
  const projectId = process.env.GCLOUD_PROJECT || config.projectId;
  if (projectId !== config.projectId) throw new Error('Unexpected project.');
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('Unset emulator variables before purging cloud data.');
  }
  require('./init-cloud-admin.cjs').initCloudAdmin(projectId);
  const db = getFirestore();
  const report = { projectId, collections: {}, authUsers: 0 };

  const roots = await db.listCollections();
  for (const col of roots) {
    const before = await col.count().get();
    await db.recursiveDelete(col);
    report.collections[col.id] = before.data().count;
  }

  let pageToken;
  do {
    const page = await getAuth().listUsers(1000, pageToken);
    if (page.users.length) {
      await getAuth().deleteUsers(page.users.map((u) => u.uid));
      report.authUsers += page.users.length;
    }
    pageToken = page.pageToken;
  } while (pageToken);

  console.log(JSON.stringify(report));
})().catch((e) => {
  console.error(e.message || e);
  process.exitCode = 1;
});