import { formatPlate, plateKey, validPlate, plateError } from "./license-plate";
import express from "express";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { z } from "zod";
import type { GuestProfile, SavedCar } from "./contracts";
import { ApiError, assertGuest, hashGuestToken, staffSession } from "./access";
import { billingOnly, emptyDetails } from "./booking-details";
import { customerDetailsSchema } from "./commerce/domain";
import { handleStripeWebhook } from "./commerce/online-payment";
import { paymentsConfigured } from "./commerce/stripe-client";
import { commerceRouter } from "./commerce/router";
import { deleteOwnAccount } from "./account-deletion";

const email = z.string().trim().toLowerCase().email().max(254);
const phone = z
  .string()
  .trim()
  .min(9)
  .max(32)
  .regex(/^\+?[\d ()-]+$/)
  .refine((v) => /^\d{9,15}$/.test(v.replace(/\D/g, "")));
const sessionInput = z.object({ email, phone }).strict();
const patchInput = z
  .object({
    firstName: z.string().trim().min(1).max(100).optional(),
    lastName: z.string().trim().min(1).max(100).optional(),
    savedBilling: z
      .object({
        billingType: z.enum(["individual", "company"]),
        address: z.string(),
        country: z.string(),
        county: z.string(),
        city: z.string(),
        postalCode: z.string(),
        company: z.string(),
        companyVAT: z.string(),
        companyReg: z.string(),
        companyAddress: z.string(),
      })
      .strict()
      .transform((b, ctx) => {
        const result = customerDetailsSchema.safeParse({
          ...emptyDetails("Test Client", "test@example.com"),
          carModel: "Test",
          carType: "Standard",
          ...b,
        });
        if (!result.success) {
          ctx.addIssue({
            code: "custom",
            message: "Date de facturare incomplete sau invalide.",
          });
          return z.NEVER;
        }
        return billingOnly(result.data);
      })
      .nullable()
      .optional(),
    email: email.optional(),
    phone: phone.optional(),
    name: z.string().trim().max(100).optional(),
    licensePlate: z
      .string()
      .trim()
      .refine((v) => !v || validPlate(v), plateError)
      .transform(formatPlate)
      .optional(),
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();

function projectId() {
  const id = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (!id) throw new Error("Firebase project is not configured.");
  return id;
}
function profileDto(
  uid: string,
  data: FirebaseFirestore.DocumentData,
): GuestProfile {
  return {
    uid,
    kind: "guest",
    firstName: data.firstName || "",
    lastName: data.lastName || "",
    cars: (data.cars || []).map((car: SavedCar) => ({ ...car, plate: formatPlate(car.plate || "") })),
    preferredCarId: data.preferredCarId || null,
    lastUsedCarId: data.lastUsedCarId || null,
    lastPersons: data.lastPersons || 1,
    email: data.email,
    emailVerified: data.verifiedEmail === data.email,
    savedBilling: data.savedBilling || null,
    phone: data.phone,
    name: data.name || "",
    licensePlate: formatPlate(data.licensePlate || ""),
    revision: data.revision,
    updatedAt:
      data.updatedAt?.toDate?.().toISOString() || new Date().toISOString(),
  };
}

const settingFieldMessage: Record<string, string> = {
  operatorPhone: "Telefonul trebuie să aibă între 9 și 15 cifre.",
  privacyPolicyUrl: "Adresa trebuie să înceapă cu https://.",
  capacity: "Numărul de locuri trebuie să fie între 1 și 100000.",
  onlineDiscountPercent: "Reducerea online trebuie să fie între 0 și 100.",
  atParkingDiscountPercent: "Reducerea la parcare trebuie să fie între 0 și 100.",
  reservationsPerFreeDay: "Numărul de rezervări trebuie să fie între 1 și 100.",
  dailyRateBani: "Prețul pe zi peste 30 de zile trebuie să fie între 0,01 și 1.000.000 lei.",
  priceTableBani: "Fiecare durată de la 1 la 30 de zile are nevoie de un preț între 0,01 și 1.000.000 lei.",
  pointsPerDay: "Punctele pe zi trebuie să fie între 0 și 10000.",
  benefitThreshold: "Pragul de puncte trebuie să fie cel puțin 1.",
  benefitPercent: "Reducerea trebuie să fie între 1 și 100.",
  arrivalReminderMinutes: "Mementoul de sosire trebuie să fie între 0 și 10080 de minute.",
  departureReminderMinutes: "Mementoul de plecare trebuie să fie între 0 și 1440 de minute.",
  expectedRevision: "Setările s-au schimbat. Reîncarcă pagina.",
  loyaltyVersion: "Programul de fidelizare nu este valid.",
};

type ZodIssueLike = {
  code: string;
  path: PropertyKey[];
  message?: string;
  keys?: string[];
  errors?: ZodIssueLike[][];
};

function validationFields(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  const walk = (issues: ZodIssueLike[]) => {
    for (const issue of issues) {
      if (issue.code === "unrecognized_keys") {
        for (const key of issue.keys || [])
          fields[key] ||= "Câmp necunoscut. Reîncarcă setările.";
        continue;
      }
      if (issue.code === "invalid_union" && issue.errors?.length) {
        for (const group of issue.errors) walk(group);
      }
      // A row of the price table reports on the table, with the row named in its message.
      if (issue.path[0] === "priceTableBani") {
        fields.priceTableBani ||=
          issue.code === "custom" && issue.message
            ? issue.message
            : settingFieldMessage.priceTableBani;
        continue;
      }
      const key = String(issue.path.at(-1) ?? "");
      if (!key) continue;
      fields[key] ||=
        key === "plate" || key === "licensePlate"
          ? plateError
          : settingFieldMessage[key] || "Verifică valoarea acestui câmp.";
    }
  };
  walk(error.issues as ZodIssueLike[]);
  return fields;
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((req, res, next) => {
    const requestId = randomUUID();
    const started = Date.now();
    res.locals.requestId = requestId;
    res.set("X-Request-Id", requestId);
    res.on("finish", () => {
      console.info(
        JSON.stringify({
          event: "api_request",
          requestId,
          method: req.method,
          // Route templates omit customer identifiers and query parameters.
          route: req.route?.path ?? "unmatched",
          status: res.statusCode,
          durationMs: Date.now() - started,
        }),
      );
    });
    next();
  });
  app.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const allowed = (process.env.ALLOWED_ORIGINS || "")
      .split(",")
      .filter(Boolean);
    const origin = req.header("origin");
    if (origin && !allowed.includes(origin))
      return res.status(403).json({
        code: "FORBIDDEN",
        message: "Origine nepermisă.",
        retryable: false,
      });
    if (origin) {
      res.set("Access-Control-Allow-Origin", origin);
      res.vary("Origin");
    }
    res.set(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Idempotency-Key, X-Client-Authorization",
    );
    res.set("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  app.post(
    "/v1/webhooks/stripe",
    express.raw({ type: "application/json", limit: "16kb" }),
    (req, res, next) => {
      const preserved = (req as express.Request & { rawBody?: Buffer }).rawBody;
      const raw = Buffer.isBuffer(preserved) && preserved.length > 0 ? preserved : (req.body as Buffer);
      handleStripeWebhook(raw, req.header("stripe-signature") || "")
        .then((result) => res.json(result))
        .catch(next);
    },
  );
  app.use(express.json({ limit: "16kb" }));
  const route =
    (
      handler: (
        req: express.Request,
        res: express.Response,
      ) => Promise<unknown>,
    ) =>
    (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      handler(req, res).catch(next);
    };

  app.get("/v1/meta", (_req, res) =>
    res.json({
      projectId: projectId(),
      apiVersion: 1,
      stage: "applications",
      environment:
        process.env.FUNCTIONS_EMULATOR === "true" ? "emulator" : "cloud",
      capabilities: { bookings: true, payments: paymentsConfigured() },
    }),
  );
  app.post(
    "/v1/guest/session",
    route(async (req, res) => {
      const input = sessionInput.parse(req.body);
      const normalized = input.email;
      const db = getFirestore();
      const limitRef = db.doc(
        `sessionLimits/${createHash("sha256").update(req.ip || normalized).digest("hex")}`,
      );
      await db.runTransaction(async (tx) => {
        const s = await tx.get(limitRef),
          now = Date.now(),
          recent = now - (s.get("since") || 0) < 600000,
          count = recent ? s.get("count") || 0 : 0;
        if (count >= 30)
          throw new ApiError(
            429,
            "UNAVAILABLE",
            "Prea multe încercări. Reîncearcă mai târziu.",
          );
        tx.set(limitRef, {
          since: recent ? s.get("since") : now,
          count: count + 1,
        });
      });
      const sessionToken = randomBytes(32).toString("base64url");
      const hash = hashGuestToken(sessionToken);
      const identity = db.doc(
        `emailIdentities/${createHash("sha256").update(normalized).digest("hex")}`,
      );
      const opened = await db.runTransaction(async (tx) => {
        const index = await tx.get(identity);
        if (index.exists) {
          const uid = index.get("uid") as string;
          const profile = await tx.get(db.doc(`users/${uid}`));
          if (!profile.exists || profile.get("deletionInProgress") || profile.get("email") !== normalized)
            throw new ApiError(
              409,
              "CONFLICT",
              "Profilul a fost modificat. Reia autentificarea.",
            );
          const previous = profile.get("sessionHash") as string | undefined;
          tx.update(profile.ref, {
            sessionHash: hash,
            phone: input.phone,
            updatedAt: Timestamp.now(),
          });
          tx.set(db.doc(`guestSessions/${hash}`), { uid });
          if (previous) tx.delete(db.doc(`guestSessions/${previous}`));
          return {
            uid,
            data: { ...profile.data()!, sessionHash: hash, phone: input.phone },
          };
        }
        const uid = randomUUID();
        const customers = await tx.get(
          db.collection("customers").where("email", "==", normalized).limit(5),
        );
        const unowned = customers.docs.filter((doc) => !doc.get("ownerUid"));
        const claim = unowned.length === 1 ? unowned[0] : null;
        if (customers.docs.some((customer) => customer.get("deletionInProgress")))
          throw new ApiError(409, "CONFLICT", "Ștergerea definitivă este în curs.");
        const bookings = claim
          ? await tx.get(
              db
                .collection("bookings")
                .where("customerId", "==", claim.id)
                .limit(40),
            )
          : null;
        const latest = bookings?.docs
          .slice()
          .sort(
            (a, b) =>
              (b.get("arrivalAt")?.toMillis?.() || 0) -
              (a.get("arrivalAt")?.toMillis?.() || 0),
          )[0];
        const rawDetails = latest?.get("customerDetails");
        const details = rawDetails
          ? {
              ...emptyDetails(latest?.get("name") || "", normalized),
              ...rawDetails,
              email: normalized,
            }
          : null;
        const plate = latest?.get("licensePlate") || "";
        const car =
          details?.carModel && plate
            ? {
                id: randomUUID(),
                plate: formatPlate(plate),
                model: String(details.carModel),
                type: String(details.carType || "Standard"),
              }
            : null;
        const savedProfile = claim?.get("profile");
        const savedCars = savedProfile?.cars || (car ? [car] : []);
        const preferredCarId = savedProfile?.preferredCarId || car?.id || null;
        const created = {
          email: normalized,
          verifiedEmail: normalized,
          phone: input.phone,
          uid,
          kind: "guest",
          name: claim?.get("name") || latest?.get("name") || "",
          firstName: savedProfile?.firstName || details?.firstName || "",
          lastName: savedProfile?.lastName || details?.lastName || "",
          licensePlate: savedCars.find((item: SavedCar) => item.id === preferredCarId)?.plate || plate,
          cars: savedCars,
          preferredCarId,
          lastUsedCarId: car?.id || null,
          lastPersons: details?.numberOfPersons || 1,
          savedBilling:
            savedProfile?.savedBilling || (details?.address && details?.country && details?.billingType
              ? billingOnly(details)
              : null),
          revision: 1,
          sessionHash: hash,
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        };
        tx.create(db.doc(`users/${uid}`), created);
        tx.create(identity, { uid });
        tx.set(db.doc(`guestSessions/${hash}`), { uid });
        if (claim) {
          const { profile: _profile, searchPrefixes: _prefixes, ...loyalty } = claim.data();
          tx.update(claim.ref, { ownerUid: uid, profile: FieldValue.delete() });
          tx.set(db.doc(`users/${uid}/meta/loyalty`), {
            ...loyalty,
            id: claim.id,
            ownerUid: uid,
          });
          bookings?.docs.forEach((booking) =>
            tx.update(booking.ref, { ownerUid: uid }),
          );
        }
        return { uid, data: created };
      });
      res.json({
        profile: profileDto(opened.uid, opened.data),
        sessionToken,
      });
    }),
  );
  app.post(
    "/v1/me/delete",
    route(async (req, res) => {
      const token = await assertGuest(req);
      z.object({ confirmation: z.literal("STERGE") }).strict().parse(req.body);
      res.json(await deleteOwnAccount(token.uid));
    }),
  );
  app.get(
    "/v1/me",
    route(async (req, res) => {
      const token = await assertGuest(req);
      const snapshot = await getFirestore().doc(`users/${token.uid}`).get();
      if (!snapshot.exists)
        throw new ApiError(
          404,
          "NOT_FOUND",
          "Completează emailul și telefonul pentru a continua.",
        );
      res.json({ profile: profileDto(token.uid, snapshot.data()!) });
    }),
  );
  app.patch(
    "/v1/me",
    route(async (req, res) => {
      const token = await assertGuest(req);
      const { expectedRevision, ...patch } = patchInput.parse(req.body);
      const ref = getFirestore().doc(`users/${token.uid}`);
      const data = await getFirestore().runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists || snapshot.get("deletionInProgress"))
          throw new ApiError(404, "NOT_FOUND", "Profilul nu este disponibil.");
        if (snapshot.get("revision") !== expectedRevision)
          throw new ApiError(
            409,
            "CONFLICT",
            "Profilul a fost modificat. Reîncarcă datele și încearcă din nou.",
          );
        const firstName = patch.firstName ?? snapshot.get("firstName") ?? "";
        const lastName = patch.lastName ?? snapshot.get("lastName") ?? "";
        const contactName = `${firstName} ${lastName}`.trim();
        if (
          (patch.firstName !== undefined || patch.lastName !== undefined) &&
          (!firstName || !lastName || contactName.length > 100)
        )
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "Completează numele și prenumele (maximum 100 de caractere împreună).",
          );
        let emailChanged = false;
        if (patch.email && patch.email !== snapshot.get("email")) {
          const indexRef = (value: string) =>
            getFirestore().doc(
              `emailIdentities/${createHash("sha256").update(value.toLowerCase().trim()).digest("hex")}`,
            );
          const nextIndex = indexRef(patch.email),
            previousIndex = indexRef(snapshot.get("email"));
          const [existing, oldIndex, duplicates] = await Promise.all([
            transaction.get(nextIndex),
            transaction.get(previousIndex),
            transaction.get(
              getFirestore()
                .collection("users")
                .where("email", "==", patch.email)
                .limit(2),
            ),
          ]);
          if (
            (existing.exists && existing.get("uid") !== token.uid) ||
            duplicates.docs.some((d) => d.id !== token.uid)
          )
            throw new ApiError(
              409,
              "CONFLICT",
              "Emailul este asociat altui profil.",
            );
          emailChanged = true;
          transaction.set(nextIndex, { uid: token.uid });
          if (oldIndex.get("uid") === token.uid)
            transaction.delete(previousIndex);
        }
        const updated = {
          ...patch,
          ...(emailChanged ? {verifiedEmail: patch.email} : {}),
          ...(patch.firstName !== undefined || patch.lastName !== undefined
            ? { name: contactName }
            : {}),
          revision: expectedRevision + 1,
          updatedAt: Timestamp.now(),
        };
        transaction.update(ref, updated);
        return { ...snapshot.data()!, ...updated };
      });
      res.json({ profile: profileDto(token.uid, data) });
    }),
  );
  app.post(
    "/v1/me/cars",
    route(async (req, res) => {
      const token = await assertGuest(req);
      const input = z
        .object({
          action: z.enum(["save", "remove", "prefer"]),
          expectedRevision: z.number().int().nonnegative(),
          id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
          car: z
            .object({
              plate: z.string().refine(validPlate, plateError).transform(formatPlate),
              model: z.string().trim().min(1).max(100),
              type: z.string().trim().min(1).max(100),
            })
            .strict()
            .optional(),
        })
        .strict()
        .parse(req.body);
      const ref = getFirestore().doc(`users/${token.uid}`);
      const data = await getFirestore().runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        if (!snapshot.exists || snapshot.get("deletionInProgress"))
          throw new ApiError(404, "NOT_FOUND", "Profil indisponibil.");
        if (snapshot.get("revision") !== input.expectedRevision)
          throw new ApiError(
            409,
            "CONFLICT",
            "Lista s-a modificat. Reîncarcă profilul și încearcă din nou.",
          );
        let cars = (snapshot.get("cars") || []) as SavedCar[];
        let preferredCarId = snapshot.get("preferredCarId") || null,
          lastUsedCarId = snapshot.get("lastUsedCarId") || null;
        const current = cars.find((c) => c.id === input.id);
        if (input.action === "save") {
          if (!input.car)
            throw new ApiError(
              400,
              "VALIDATION_ERROR",
              "Completează datele mașinii.",
            );
          if (
            cars.some(
              (c) =>
                c.id !== input.id &&
                plateKey(c.plate || "") === plateKey(input.car!.plate),
            )
          )
            throw new ApiError(
              409,
              "CONFLICT",
              "Mașina este deja salvată. Selecteaz-o din listă.",
            );
          if (!current && cars.length >= 50)
            throw new ApiError(
              400,
              "VALIDATION_ERROR",
              "Poți salva maximum 50 de mașini.",
            );
          const car = { ...input.car, id: input.id };
          cars = current
            ? cars.map((c) => (c.id === input.id ? car : c))
            : [...cars, car];
          if (!preferredCarId) preferredCarId = input.id;
        } else {
          if (!current)
            throw new ApiError(
              404,
              "NOT_FOUND",
              "Mașina nu mai este disponibilă.",
            );
          if (input.action === "prefer") {
            preferredCarId = input.id;
            lastUsedCarId = input.id;
          } else {
            cars = cars.filter((c) => c.id !== input.id);
            if (preferredCarId === input.id)
              preferredCarId = cars[0]?.id || null;
            if (lastUsedCarId === input.id) lastUsedCarId = null;
          }
        }
        const patch = {
          cars,
          preferredCarId,
          lastUsedCarId,
          revision: input.expectedRevision + 1,
          updatedAt: Timestamp.now(),
        };
        tx.update(ref, patch);
        return { ...snapshot.data()!, ...patch };
      });
      res.json({ profile: profileDto(token.uid, data) });
    }),
  );
  app.get(
    "/v1/staff/session",
    route(async (req, res) => {
      res.json({ session: await staffSession(req) });
    }),
  );
  app.use("/v1", commerceRouter());
  app.use((_req, res) =>
    res.status(404).json({
      code: "NOT_FOUND",
      message: "Ruta nu este disponibilă.",
      retryable: false,
    }),
  );
  app.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : undefined);
        return;
      }
      if (
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        (error as { type?: string })?.type === "entity.too.large"
      ) {
        const fields =
          error instanceof z.ZodError ? validationFields(error) : {};
        return res.status(400).json({
          code: "VALIDATION_ERROR",
          message:
            error instanceof z.ZodError &&
            error.issues.some((issue) =>
              ["plate", "licensePlate"].includes(String(issue.path.at(-1))),
            )
              ? plateError
              : "Verifică datele completate.",
          ...(Object.keys(fields).length ? { fields } : {}),
          retryable: false,
        });
      }
      if (error instanceof ApiError)
        return res.status(error.status).json({
          code: error.code,
          message: error.message,
          retryable: error.status >= 500,
        });
      console.error("api_error", {
        requestId: res.locals.requestId,
        type: error instanceof Error ? error.name : "unknown",
      });
      return res.status(503).json({
        code: "UNAVAILABLE",
        message: "Serviciul nu este disponibil momentan. Încearcă din nou.",
        retryable: true,
      });
    },
  );
  return app;
}
