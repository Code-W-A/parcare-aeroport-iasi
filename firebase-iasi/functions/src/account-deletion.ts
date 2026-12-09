import { FieldValue, getFirestore } from "firebase-admin/firestore";

const db = getFirestore;

async function detachAll(collection: string, uid: string, patch: Record<string, unknown>) {
  const query = db().collection(collection).where("ownerUid", "==", uid).limit(200);
  for (;;) {
    const page = await query.get();
    if (page.empty) return;
    const batch = db().batch();
    for (const doc of page.docs) batch.update(doc.ref, patch);
    await batch.commit();
  }
}

/**
 * Deletes a mobile guest account at the owner's request (App Store 5.1.1(v)).
 * The profile, saved cars, billing details, notifications, sessions and the email
 * index are removed. Bookings and the customer record stay as transaction records
 * (invoicing / accounting retention), detached from the deleted account.
 * Every step is idempotent, so a failed request can simply be retried.
 */
export async function deleteOwnAccount(uid: string) {
  await detachAll("bookings", uid, { ownerUid: null });
  await detachAll("customers", uid, { ownerUid: null, profile: FieldValue.delete() });
  const user = db().doc(`users/${uid}`);
  for (const collection of await user.listCollections()) await db().recursiveDelete(collection);
  await db().runTransaction(async (tx) => {
    const [identities, sessions] = await Promise.all([
      tx.get(db().collection("emailIdentities").where("uid", "==", uid)),
      tx.get(db().collection("guestSessions").where("uid", "==", uid)),
    ]);
    for (const doc of [...identities.docs, ...sessions.docs]) tx.delete(doc.ref);
    tx.delete(user);
  });
  return { deleted: true };
}
