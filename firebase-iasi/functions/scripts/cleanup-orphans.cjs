// Finds report movements and user notifications whose booking no longer exists.
// Dry run by default; set IASI_CLEANUP_APPLY=true to delete what it lists.
const { getFirestore } = require('firebase-admin/firestore');
const config = require('../../project.json');

(async () => {
  const projectId = process.env.GCLOUD_PROJECT || config.projectId;
  if (projectId !== config.projectId) throw new Error('Unexpected project.');
  const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  if (emulator) require('firebase-admin/app').initializeApp({ projectId });
  else require('./init-cloud-admin.cjs').initCloudAdmin(projectId);
  const db = getFirestore();
  const apply = process.env.IASI_CLEANUP_APPLY === 'true';

  const exists = new Map();
  const bookingExists = async (id) => {
    if (!exists.has(id)) exists.set(id, (await db.doc(`bookings/${id}`).get()).exists);
    return exists.get(id);
  };

  const movements = [];
  for (const doc of (await db.collection('movements').get()).docs) {
    const id = doc.get('bookingId');
    if (id && !(await bookingExists(id))) movements.push(doc);
  }
  const notifications = [];
  for (const doc of (await db.collectionGroup('notifications').get()).docs) {
    const id = doc.get('bookingId');
    const user = doc.ref.parent.parent;
    if (id && user?.parent.id === 'users' && !(await bookingExists(id))) notifications.push(doc);
  }
  const pending = await db.collection('deletions').where('pending', '==', true).get();

  console.log(`Project: ${projectId}${emulator ? ' (emulator)' : ''} · ${apply ? 'APPLY' : 'dry run'}`);
  console.log(`\nMovements without booking: ${movements.length}`);
  for (const m of movements)
    console.log(`  ${m.id} · ${m.get('kind')} · ${m.get('scheduledLocal')} · ${m.get('code') || ''}`);
  console.log(`\nNotifications without booking: ${notifications.length}`);
  for (const n of notifications)
    console.log(`  ${n.ref.parent.parent.id.slice(0, 6)}… · ${n.get('title')} · booking ${n.get('bookingId')}`);
  console.log(`\nDeletion jobs still pending (retried every 15 min): ${pending.size}`);
  for (const j of pending.docs) console.log(`  ${j.id}`);

  if (!apply) return console.log('\nNothing changed. Re-run with IASI_CLEANUP_APPLY=true to delete the items above.');

  for (const m of movements) await m.ref.delete();
  for (const n of notifications) {
    const meta = n.ref.parent.parent.collection('meta').doc('notifications');
    await db.runTransaction(async (tx) => {
      const [current, inbox] = await tx.getAll(n.ref, meta);
      if (!current.exists) return;
      if (inbox.exists && !current.get('readAt') && current.get('sequence') > (inbox.get('readThrough') || 0))
        tx.update(meta, { unread: Math.max(0, (inbox.get('unread') || 0) - 1) });
      tx.delete(n.ref);
    });
  }
  console.log(`\nDeleted ${movements.length} movements and ${notifications.length} notifications.`);
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
