import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import type { ApiErrorCode, StaffSession } from "./contracts";

export type GuestIdentity = { uid: string; email: string };

export function hashGuestToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ApiErrorCode,
    message: string,
  ) {
    super(message);
  }
}
function presentedAuthorization(req: Request) {
  return req.header("x-client-authorization") || req.header("authorization") || "";
}
export async function authenticate(req: Request): Promise<DecodedIdToken> {
  const match = presentedAuthorization(req).match(/^Bearer (\S+)$/i);
  if (!match)
    throw new ApiError(
      401,
      "UNAUTHENTICATED",
      "Sesiunea a expirat. Reia autentificarea.",
    );
  try {
    return await getAuth().verifyIdToken(match[1]);
  } catch {
    throw new ApiError(
      401,
      "UNAUTHENTICATED",
      "Sesiunea a expirat. Reia autentificarea.",
    );
  }
}
export async function assertGuest(req: Request): Promise<GuestIdentity> {
  const match = presentedAuthorization(req).match(/^Guest (\S+)$/i);
  if (!match)
    throw new ApiError(
      401,
      "UNAUTHENTICATED",
      "Sesiunea a expirat. Reia autentificarea.",
    );
  const hash = hashGuestToken(match[1]);
  const db = getFirestore();
  const link = await db.doc(`guestSessions/${hash}`).get();
  const uid = link.get("uid");
  const profile = typeof uid === "string" ? await db.doc(`users/${uid}`).get() : null;
  if (!link.exists || !profile?.exists || profile.get("deletionInProgress") || profile.get("sessionHash") !== hash)
    throw new ApiError(
      401,
      "UNAUTHENTICATED",
      "Sesiunea a expirat. Reia autentificarea.",
    );
  return { uid, email: profile.get("email") || "" };
}
/** Server-to-server calls of the website integration, made only by our Next.js webhook. */
export function assertIntegration(req: Request) {
  const expected = process.env.IASI_INTEGRATION_KEY || "";
  if (!expected)
    throw new ApiError(503, "UNAVAILABLE", "Integrarea cu site-ul nu este configurată.");
  const presented = presentedAuthorization(req).match(/^Integration (\S+)$/i)?.[1] || "";
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(presented), digest(expected)))
    throw new ApiError(401, "UNAUTHENTICATED", "Cheia integrării nu este validă.");
}
export async function staffSession(req: Request): Promise<StaffSession> {
  const presented = presentedAuthorization(req);
  if (/^Guest /i.test(presented))
    throw new ApiError(403, "FORBIDDEN", "Nu ai acces la administrare.");
  const token = await authenticate(req);
  if (!["admin", "operator"].includes(token.role))
    throw new ApiError(403, "FORBIDDEN", "Nu ai acces la administrare.");
  const bearer = presented.match(/^Bearer (\S+)$/i)![1];
  try {
    await getAuth().verifyIdToken(bearer, true);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "auth/id-token-revoked" || code === "auth/user-disabled" || code === "auth/user-not-found")
      throw new ApiError(401, "UNAUTHENTICATED", "Sesiunea a fost revocată.");
    if (code === "auth/id-token-expired")
      throw new ApiError(401, "UNAUTHENTICATED", "Sesiunea a expirat. Reia autentificarea.");
    throw new ApiError(503, "UNAVAILABLE", "Sesiunea nu poate fi verificată momentan. Reîncearcă.");
  }
  const access = await getFirestore().doc(`staffAccess/${token.uid}`).get();
  if (
    !access.exists ||
    access.get("enabled") !== true ||
    access.get("role") !== token.role
  )
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Accesul la administrare nu este activ.",
    );
  return { uid: token.uid, email: token.email || null, role: token.role };
}
