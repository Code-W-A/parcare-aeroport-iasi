import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { z } from "zod";
import { ApiError } from "./access";
import type { MobileUpdatePolicy } from "./contracts";

const emptyRule = { enabled: false, minimumBuild: "", storeUrl: "" };
const defaultPolicy: MobileUpdatePolicy = { revision: 0, ios: emptyRule, android: emptyRule };
const policyRef = () => getFirestore().doc("publicConfig/mobileUpdate");

function ruleSchema(platform: "ios" | "android") {
  return z.object({
    enabled: z.boolean(),
    minimumBuild: z.string().trim().max(32),
    storeUrl: z.string().trim().max(2048),
  }).strict().superRefine(({ enabled, minimumBuild, storeUrl }, ctx) => {
    const validBuild = platform === "ios"
      ? /^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/.test(minimumBuild)
      : /^[1-9]\d{0,9}$/.test(minimumBuild) && Number(minimumBuild) <= 2_100_000_000;
    if ((enabled || minimumBuild) && !validBuild)
      ctx.addIssue({ code: "custom", path: ["minimumBuild"], message: "Buildul minim nu este valid." });

    const url = URL.canParse(storeUrl) ? new URL(storeUrl) : null;
    const validUrl = url && url.protocol === "https:" && !url.port && !url.username && !url.password &&
      (platform === "ios"
        ? url.hostname === "apps.apple.com" && /^\/(?:[a-z]{2}\/)?app\/(?:[^/]+\/)?id[1-9]\d*\/?$/.test(url.pathname)
        : url.hostname === "play.google.com" && url.pathname === "/store/apps/details" &&
          url.searchParams.getAll("id").length === 1 && url.searchParams.get("id") === "ro.parcareiasi.demo");
    if ((enabled || storeUrl) && !validUrl)
      ctx.addIssue({ code: "custom", path: ["storeUrl"], message: "Introdu linkul HTTPS al aplicației din magazin." });
  }).transform(rule => ({
    ...rule,
    storeUrl: rule.storeUrl ? new URL(rule.storeUrl).href : "",
  }));
}

export const mobileUpdateInput = z.object({
  revision: z.number().int().nonnegative(),
  ios: ruleSchema("ios"),
  android: ruleSchema("android"),
}).strict();

export async function getMobileUpdate(): Promise<MobileUpdatePolicy> {
  const snapshot = await policyRef().get();
  if (!snapshot.exists) return defaultPolicy;
  return mobileUpdateInput.parse(snapshot.data());
}

export async function saveMobileUpdate(input: MobileUpdatePolicy, actorUid: string): Promise<MobileUpdatePolicy> {
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const ref = policyRef();
    const snapshot = await tx.get(ref);
    if ((snapshot.get("revision") ?? 0) !== input.revision)
      throw new ApiError(409, "CONFLICT", "Regula s-a schimbat. Reîncarcă tabul și încearcă din nou.");
    const policy = { ...input, revision: input.revision + 1 };
    tx.set(ref, policy);
    tx.create(db.collection("configurationAudit").doc(), {
      actorUid,
      createdAt: FieldValue.serverTimestamp(),
      revision: policy.revision,
      action: "mobile-update",
    });
    return policy;
  });
}
