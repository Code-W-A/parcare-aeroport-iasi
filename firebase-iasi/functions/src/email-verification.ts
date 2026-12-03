import { createHash } from "node:crypto";
import { getFirestore, type Transaction } from "firebase-admin/firestore";

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Find the single guest profile already stored for this email. */
export async function matchingGuest(tx: Transaction, email: string) {
  const db = getFirestore();
  const [index, matches] = await Promise.all([
    tx.get(db.doc(`emailIdentities/${digest(email)}`)),
    tx.get(db.collection("users").where("email", "==", email).limit(2)),
  ]);
  const profile = matches.docs[0];
  if (
    matches.size !== 1 ||
    profile.get("kind") !== "guest" ||
    (index.exists && index.get("uid") !== profile.id)
  )
    return null;
  return profile;
}
