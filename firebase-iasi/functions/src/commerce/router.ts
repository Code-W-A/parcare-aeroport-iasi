import { getMobileUpdate, mobileUpdateInput, saveMobileUpdate } from "../mobile-update";
import { matchingGuest } from "../email-verification";
import express from "express";
import { zeroFreeDays } from "./free-days";
import { getFirestore } from "firebase-admin/firestore";
import { z } from "zod";
import { ApiError, assertGuest, assertIntegration, staffSession } from "../access";
import {
  configSchema,
  emptyCustomer,
  inputSchema,
  staffInputSchema,
  iso,
  localTime,
  searchTerm,
  periodSchema,
  customerProfileSchema,
  revisionSchema,
  bookingDto,
} from "./domain";
import { beginOnlinePayment, expireOnlineHolds, onlinePaymentView } from "./online-payment";
import { paymentsConfigured } from "./stripe-client";
import { saveWebsiteOrder, websiteOrderSchema } from "./website";
import { deleteBooking, deleteCustomer, previewBookingDeletion, previewCustomerDeletion } from "./deletion-preview";
import {
  availability,
  adjustLoyalty,
  createBooking,
  registerCustomer,
  resolveCustomerProfile,
  updateCustomerProfile,
  getConfig,
  mutateBooking,
  quoteFor,
  previewGuestEdit,
  readNotification,
  saveConfig,
} from "./service";
import {
  adminBookings,
  dayRange,
  id,
  movementDto,
  operations,
  ownBookings,
  page,
  parkingOccupancy,
  parkingForecast,
  reportQuery,
  reports,
} from "./queries";
export function commerceRouter() {
  const router = express.Router();
  const db = () => getFirestore();
  const route =
    (
      handler: (
        req: express.Request,
        res: express.Response,
      ) => Promise<unknown>,
    ): express.RequestHandler =>
    (req, res, next) => {
      handler(req, res).catch(next);
    };
  const key = (r: express.Request) => r.header("idempotency-key");
  const deletionInput = z.object({
    token: z.string().regex(/^[a-f0-9]{64}$/),
    confirmation: z.literal("ȘTERGE").optional(),
  }).strict();
  for (const [resource, remove] of [
    ["bookings", deleteBooking], ["customers", deleteCustomer],
  ] as const) {
    router.post(`/admin/${resource}/:id/delete`, route(async (req, res) => {
      const staff = await staffSession(req);
      if (staff.role !== "admin") throw new ApiError(403, "FORBIDDEN", "Doar administratorul poate șterge date.");
      const { token } = deletionInput.parse(req.body);
      res.json(await remove(id(req.params.id), token));
    }));
  }
  router.get(
    "/admin/bookings/:id/deletion-preview",
    route(async (req, res) => {
      const staff = await staffSession(req);
      if (staff.role !== "admin") throw new ApiError(403, "FORBIDDEN", "Doar administratorul poate șterge date.");
      res.json(await previewBookingDeletion(id(req.params.id)));
    }),
  );
  router.get(
    "/admin/customers/:id/deletion-preview",
    route(async (req, res) => {
      const staff = await staffSession(req);
      if (staff.role !== "admin") throw new ApiError(403, "FORBIDDEN", "Doar administratorul poate șterge date.");
      res.json(await previewCustomerDeletion(id(req.params.id)));
    }),
  );
  router.post("/integrations/website/bookings", route(async (req, res) => {
    assertIntegration(req);
    res.json(await saveWebsiteOrder(websiteOrderSchema.parse(req.body)));
  }));
  router.get("/mobile-update", route(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ policy: await getMobileUpdate() });
  }));
  router.put("/admin/mobile-update", route(async (req, res) => {
    const staff = await staffSession(req);
    if (staff.role !== "admin")
      throw new ApiError(403, "FORBIDDEN", "Doar administratorul poate modifica politica de actualizare.");
    const result = mobileUpdateInput.safeParse(req.body);
    if (!result.success) {
      const issue = result.error.issues[0];
      const platform = issue.path[0] === "ios" ? "iOS: " : issue.path[0] === "android" ? "Android: " : "";
      throw new ApiError(400, "VALIDATION_ERROR", platform + (issue.code === "custom" ? issue.message : "Datele de actualizare nu sunt valide."));
    }
    res.json({ policy: await saveMobileUpdate(result.data, staff.uid) });
  }));
  router.get(
    "/config",
    route(async (_req, res) => res.json({ config: await getConfig() })),
  );
  router.put(
    "/admin/config",
    route(async (req, res) => {
      const staff = await staffSession(req);
      if (staff.role !== "admin")
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Doar administratorul poate modifica setările.",
        );
      res.json({
        config: await saveConfig(
          staff.uid,
          configSchema.parse(req.body),
          key(req),
        ),
      });
    }),
  );
  router.post(
    "/availability",
    route(async (req, res) => {
      await assertGuest(req);
      await expireOnlineHolds();
      res.json(await availability(inputSchema.parse(req.body)));
    }),
  );
  router.post(
    "/quotes",
    route(async (req, res) => {
      const user = await assertGuest(req);
      const input = periodSchema
        .extend({
          applyBenefit: z.boolean().default(false),
          paymentMethod: z.enum(["online", "at_parking"]).optional(),
        })
        .strict()
        .parse(req.body);
      res.json({ quote: await quoteFor(user.uid, input) });
    }),
  );
  router.post(
    "/bookings/requests",
    route(async (req, res) => {
      const user = await assertGuest(req);
      const input = inputSchema
        .extend({
          saveBilling: z.boolean().optional(),
          applyBenefit: z.boolean().default(false),
          configRevision: z.number().int(),
          benefitRevision: z.number().int(),
          expiresAt: z.string().datetime(),
        })
        .strict()
        .parse(req.body);
      await expireOnlineHolds();
      const created = await createBooking(user.uid, true, input, key(req));
      if (created.booking.bookingStatus !== "pending_payment") {
        res.json(created);
        return;
      }
      res.json({ ...created, payment: await beginOnlinePayment(user.uid, created.booking.id) });
    }),
  );
  router.get("/bookings/:id/payment", route(async (req, res) => {
    const user = await assertGuest(req);
    res.json(await onlinePaymentView(user.uid, id(req.params.id)));
  }));
  router.post("/bookings/:id/payments/stripe", route(async (req, res) => {
    const user = await assertGuest(req);
    if (!paymentsConfigured())
      throw new ApiError(503, "UNAVAILABLE", "Plata online nu este configurată.");
    res.json({ payment: await beginOnlinePayment(user.uid, id(req.params.id)) });
  }));
  router.get(
    "/bookings",
    route(async (req, res) => {
      const user = await assertGuest(req);
      res.json(await ownBookings(user.uid, req.query));
    }),
  );
  const editSchema = periodSchema.extend({
    licensePlate: inputSchema.shape.licensePlate, expectedRevision: revisionSchema,
  }).strict();
  router.post("/bookings/:id/edit-preview", route(async (req, res) => {
    const user = await assertGuest(req);
    res.json(await previewGuestEdit(user.uid, id(req.params.id), editSchema.parse(req.body)));
  }));
  router.patch("/bookings/:id", route(async (req, res) => {
    const user = await assertGuest(req);
    const edit = editSchema.extend({ token: z.string().regex(/^[a-f0-9]{64}$/) }).parse(req.body);
    const { booking } = await mutateBooking(user.uid, id(req.params.id), "edit",
      { expectedRevision: edit.expectedRevision, guestEdit: edit }, key(req));
    res.json({ booking });
  }));
  router.post(
    "/bookings/:id/cancellation-request",
    route(async (req, res) => {
      const user = await assertGuest(req);
      const bookingId = id(req.params.id);
      const input = z
        .object({
          expectedRevision: revisionSchema,
          reason: z.string().trim().min(3).max(500),
        })
        .strict()
        .parse(req.body);
      await db().runTransaction(async (tx) => {
        const ref = db().doc(`bookings/${bookingId}`),
          snap = await tx.get(ref);
        if (!snap.exists || snap.get("ownerUid") !== user.uid)
          throw new ApiError(404, "NOT_FOUND", "Rezervare indisponibilă.");
        const owner = await tx.get(db().doc(`users/${user.uid}`));
        if (!owner.exists || owner.get("deletionInProgress"))
          throw new ApiError(409, "CONFLICT", "Contul nu mai este disponibil.");
        if (snap.get("bookingStatus") === "pending_payment")
          throw new ApiError(409, "CONFLICT", "Plata online este în curs. Poți relua plata sau aștepta expirarea.");
        if (snap.get("cancellationRequest.status") === "pending") return;
        if (
          snap.get("revision") !== input.expectedRevision ||
          snap.get("bookingStatus") === "cancelled" ||
          snap.get("movementStatus") !== "waiting"
        )
          throw new ApiError(
            409,
            "CONFLICT",
            "Anularea nu mai poate fi solicitată. Actualizează rezervarea.",
          );
        tx.update(ref, {
          cancellationRequest: { status: "pending", reason: input.reason },
          revision: snap.get("revision") + 1,
        });
        tx.create(ref.collection("audit").doc(), {
          actorUid: user.uid,
          action: "cancellation-request",
          reason: input.reason,
          createdAt: new Date(),
        });
      });
      res.json({ ok: true });
    }),
  );
  router.get(
    "/bookings/:id",
    route(async (req, res) => {
      const user = await assertGuest(req);
      const snap = await db()
        .doc(`bookings/${id(req.params.id)}`)
        .get();
      if (!snap.exists || snap.get("ownerUid") !== user.uid)
        throw new ApiError(404, "NOT_FOUND", "Rezervarea nu este disponibilă.");
      res.json({ booking: bookingDto(snap.id, snap.data()!) });
    }),
  );
  router.get(
    "/loyalty",
    route(async (req, res) => {
      const user = await assertGuest(req);
      const snap = await db().doc(`users/${user.uid}/meta/loyalty`).get();
      res.json({
        loyalty: {
          ...(snap.data() || {
            ...emptyCustomer(
              `guest_${user.uid}`,
              { name: "", phone: "" },
              user.uid,
            ),
            revision: 0,
          }),
          ...((await getConfig()).loyaltyVersion === 2
            ? { freeDays: snap.get("freeDays") || zeroFreeDays() }
            : {}),
        },
      });
    }),
  );
  router.post("/admin/customer-match", route(async (req, res) => {
    await staffSession(req);
    const {email} = z.object({email: z.string().trim().toLowerCase().email().max(254)}).strict().parse(req.body);
    const profile = await db().runTransaction(tx => matchingGuest(tx, email));
    const config = await getConfig();
    res.json({match: profile ? {uid: profile.id, name: profile.get("name") || "", email, configRevision: config.revision,
      loyalty: !config.loyaltyEnabled ? "Programul de fidelitate este oprit." : config.loyaltyVersion === 2
        ? "Rezervarea adaugă un progres la salvare." : "Punctele se acordă la încasare."} : null});
  }));
  router.post(
    "/admin/bookings",
    route(async (req, res) => {
      const staff = await staffSession(req);
      const input = staffInputSchema
        .extend({
          manualTotalBani: z.number().int().min(0).max(100_000_000).optional(),
          reason: z.string().trim().max(500).optional(),
          customerId: z
            .string()
            .regex(/^[A-Za-z0-9_-]{1,128}$/),
        })
        .strict()
        .parse(req.body);
      await expireOnlineHolds();
      res.json(await createBooking(staff.uid, false, input, key(req)));
    }),
  );
  router.get(
    "/admin/bookings/search",
    route(async (req, res) => {
      await staffSession(req);
      res.json(await adminBookings(req.query));
    }),
  );
  router.get(
    "/admin/operations",
    route(async (req, res) => {
      await staffSession(req);
      res.json(await operations(req.query));
    }),
  );
  router.get(
    "/admin/occupancy",
    route(async (req, res) => {
      await staffSession(req);
      res.json(await parkingOccupancy());
    }),
  );
  router.get(
    "/admin/occupancy-forecast",
    route(async (req, res) => {
      await staffSession(req);
      res.json(await parkingForecast(req.query));
    }),
  );
  router.get(
    "/admin/stats",
    route(async (req, res) => {
      await staffSession(req);
      const day = String(req.query.day || localTime(new Date()).slice(0, 10));
      dayRange({ from: day, to: day });
      const [daily, live] = await db().getAll(
        db().doc(`dailyStats/${day}`),
        db().doc("liveStats/parking"),
      );
      res.json({
        day,
        arrivals: daily.get("arrivals") || 0,
        departures: daily.get("departures") || 0,
        parked: live.get("parked") || 0,
      });
    }),
  );
  router.get(
    "/admin/bookings/:id",
    route(async (req, res) => {
      await staffSession(req);
      const snap = await db()
        .doc(`bookings/${id(req.params.id)}`)
        .get();
      if (!snap.exists)
        throw new ApiError(404, "NOT_FOUND", "Rezervarea nu există.");
      res.json({ booking: bookingDto(snap.id, snap.data()!) });
    }),
  );
  router.get(
    "/admin/bookings/:id/audit",
    route(async (req, res) => {
      await staffSession(req);
      const bookingId = id(req.params.id);
      res.json(
        await page(
          db().collection(`bookings/${bookingId}/audit`),
          req.query,
          ["audit", bookingId],
          "createdAt",
          "desc",
          true,
          (id, data) => ({ ...data, id, createdAt: iso(data.createdAt) }),
          20,
        ),
      );
    }),
  );
  const actionSchema = z
    .object({
      expectedRevision: revisionSchema,
      reason: z.string().trim().max(500).optional(),
    })
    .strict();
  router.patch(
    "/admin/bookings/:id",
    route(async (req, res) => {
      const staff = await staffSession(req);
      const input = actionSchema
        .extend({
          details: staffInputSchema.strict(),
          manualTotalBani: z.number().int().min(0).max(100_000_000).optional(),
          allowOverCapacity: z.boolean().optional(),
        })
        .strict()
        .parse(req.body);
      if (input.allowOverCapacity && (input.reason || "").trim().length < 3)
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Completează motivul pentru depășirea limitei de locuri.",
        );
      res.json(
        await mutateBooking(
          staff.uid,
          id(req.params.id),
          "edit",
          input,
          key(req),
        ),
      );
    }),
  );
  for (const action of [
    "reject-cancellation",
    "confirm",
    "arrive",
    "depart",
    "payment-at-site",
    "cancel",
  ] as const)
    router.post(
      `/admin/bookings/:id/${action}`,
      route(async (req, res) => {
        const staff = await staffSession(req);
        res.json(
          await mutateBooking(
            staff.uid,
            id(req.params.id),
            action,
            actionSchema.parse(req.body),
            key(req),
          ),
        );
      }),
    );
  router.get(
    "/admin/customer-lookup",
    route(async (req, res) => {
      await staffSession(req);
      const search = searchTerm(String(req.query.search || ""));
      let q: FirebaseFirestore.Query = db().collection("customers");
      if (search) {
        if (search.length < 2)
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "Introdu minimum 2 caractere.",
          );
        q = q.where("searchPrefixes", "array-contains", search.slice(0, 24));
      }
      res.json(
        await page(
          q,
          req.query,
          ["customer-lookup", search],
          "name",
          "asc",
          false,
          (docId, data) => {
            const { searchPrefixes, profile, ...rest } = data;
            return { ...rest, id: docId };
          },
          20,
        ),
      );
    }),
  );
  router.get(
    "/admin/customers",
    route(async (req, res) => {
      await staffSession(req);
      const v2 = (await getConfig()).loyaltyVersion === 2;
      const directory = String(req.query.directory || "") === "true";
      const search = searchTerm(String(req.query.search || ""));
      let q: FirebaseFirestore.Query = db().collection("customers");
      if (!directory)
        q = q.where("reservationCount", ">=", v2 ? 0 : 2);
      if (search) {
        if (search.length < 2)
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "Introdu minimum 2 caractere.",
          );
        q = q.where("searchPrefixes", "array-contains", search.slice(0, 24));
      }
      res.json(
        await page(
          q,
          req.query,
          ["customers", search],
          "name",
          "asc",
          false,
          (id, data) => {
            const { searchPrefixes, profile, ...rest } = data;
            return {
              ...rest,
              id,
              ...(v2 ? { freeDays: rest.freeDays || zeroFreeDays() } : {}),
            };
          },
          50,
          ["reservationCount"],
        ),
      );
    }),
  );
  router.post(
    "/admin/customers",
    route(async (req, res) => {
      const staff = await staffSession(req);
      const input = customerProfileSchema.parse(req.body);
      res.json(await registerCustomer(staff.uid, input, key(req)));
    }),
  );
  router.get(
    "/admin/customers/:id",
    route(async (req, res) => {
      await staffSession(req);
      const ref = db().doc(`customers/${id(req.params.id)}`);
      const result = await db().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw new ApiError(404, "NOT_FOUND", "Clientul nu există.");
        const { searchPrefixes, profile: _profile, ...data } = snap.data()!;
        return { loyalty: { ...data, id: snap.id }, profile: await resolveCustomerProfile(tx, snap) };
      });
      const v2 = (await getConfig()).loyaltyVersion === 2;
      res.json({ ...result, loyalty: { ...result.loyalty,
        ...(v2 ? { freeDays: (result.loyalty as { freeDays?: unknown }).freeDays || zeroFreeDays() } : {}),
      } });
    }),
  );
  router.patch(
    "/admin/customers/:id",
    route(async (req, res) => {
      const staff = await staffSession(req);
      const input = z.object({
        details: customerProfileSchema,
        customerRevision: z.number().int().nonnegative(),
        profileRevision: z.number().int().nonnegative().nullable(),
      }).strict().parse(req.body);
      const { details, ...expected } = input;
      res.json(await updateCustomerProfile(staff.uid, id(req.params.id), details, expected, key(req)));
    }),
  );
  router.get(
    "/admin/customers/:id/vehicles",
    route(async (req, res) => {
      await staffSession(req);
      const customerId = id(req.params.id);
      const customer = await db().doc(`customers/${customerId}`).get();
      if (!customer.exists)
        throw new ApiError(404, "NOT_FOUND", "Clientul nu există.");
      const profile = await db().runTransaction(async (tx) => {
        const current = await tx.get(customer.ref);
        if (!current.exists) throw new ApiError(404, "NOT_FOUND", "Clientul nu există.");
        return resolveCustomerProfile(tx, current);
      });
      res.json({ vehicles: profile.cars, source: customer.get("ownerUid") ? "app" : "none" });
    }),
  );
  router.get(
    "/admin/customers/:id/bookings",
    route(async (req, res) => {
      await staffSession(req);
      const customerId = id(req.params.id);
      res.json(
        await page(
          db().collection("bookings").where("customerId", "==", customerId),
          req.query,
          ["customer-bookings", customerId],
          "arrivalAt",
          "desc",
          true,
          bookingDto,
          20,
        ),
      );
    }),
  );
  router.get(
    "/admin/customers/:id/ledger",
    route(async (req, res) => {
      await staffSession(req);
      const customerId = id(req.params.id);
      res.json(
        await page(
          db().collection(`customers/${customerId}/loyaltyLedger`),
          req.query,
          ["ledger", customerId],
          "createdAt",
          "desc",
          true,
          (id, d) => ({ ...d, id, createdAt: iso(d.createdAt) }),
          20,
        ),
      );
    }),
  );
  router.post(
    "/admin/customers/:id/loyalty-adjustments",
    route(async (req, res) => {
      const staff = await staffSession(req);
      const input = z
        .object({
          expectedRevision: revisionSchema,
          pointsDelta: z.number().int().min(-1_000_000).max(1_000_000),
          benefitAction: z.enum(["keep", "grant", "consume"]),
          reason: z.string().trim().min(3).max(500),
        })
        .strict()
        .parse(req.body);
      res.json({
        loyalty: await adjustLoyalty(
          staff.uid,
          id(req.params.id),
          input,
          key(req),
        ),
      });
    }),
  );
  router.get(
    "/admin/reports",
    route(async (req, res) => {
      await staffSession(req);
      res.json(await reports(req.query));
    }),
  );
  router.get(
    "/admin/reports/export",
    route(async (req, res) => {
      await staffSession(req);
      const { q } = reportQuery(req.query);
      let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
      // Stream every page: bounded memory and no silent first-page truncation.
      res.set({
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="raport-parcare.csv"',
        "X-Report-Generated-At": new Date().toISOString(),
      });
      const cell = (value: unknown) => {
        let s = String(value ?? "");
        if (/^[\s]*[=+@-]/.test(s)) s = "'" + s;
        return '"' + s.replace(/"/g, '""') + '"';
      };
      res.write(
        "\uFEFF" +
          [
            "Cod",
            "Tip",
            "Programat Europe/Bucharest",
            "Efectiv UTC",
            "Client",
            "Telefon",
            "Număr auto",
            "Plată",
            "Sumă lei",
          ]
            .map(cell)
            .join(";") +
          "\r\n",
      );
      const write = async (chunk: string) => {
        if (res.destroyed || res.write(chunk)) return;
        await new Promise<void>((resolve, reject) => {
          const clean = () => {
            res.off("drain", done);
            res.off("close", done);
            res.off("error", fail);
          };
          const done = () => {
            clean();
            resolve();
          };
          const fail = (error: Error) => {
            clean();
            reject(error);
          };
          res.once("drain", done);
          res.once("close", done);
          res.once("error", fail);
        });
      };
      while (!res.destroyed) {
        const ordered = q.orderBy("scheduledAt").orderBy("__name__");
        const batch = await (cursor ? ordered.startAfter(cursor) : ordered)
          .limit(500)
          .get();
        const lines = batch.docs
          .map((s) => {
            const m = movementDto(s.id, s.data());
            return (
              [
                m.code,
                m.kind === "arrival" ? "Sosire" : "Plecare",
                m.estimated ? `${m.scheduledLocal.slice(0, 10)} (oră neconfirmată)` : m.scheduledLocal,
                m.actualAt,
                m.name,
                m.phone,
                m.licensePlate,
                m.paymentStatus,
                (m.amountBani / 100).toFixed(2),
              ]
                .map(cell)
                .join(";") + "\r\n"
            );
          })
          .join("");
        if (!res.destroyed) await write(lines);
        if (batch.size < 500) break;
        cursor = batch.docs.at(-1);
      }
      res.end();
    }),
  );
  router.post(
    "/admin/notifications/read-all",
    route(async (req, res) => {
      const staff = await staffSession(req);
      res.json({ meta: await readNotification(staff.uid) });
    }),
  );
  router.post(
    "/admin/notifications/:id/read",
    route(async (req, res) => {
      const staff = await staffSession(req);
      res.json({
        meta: await readNotification(staff.uid, id(req.params.id)),
      });
    }),
  );
  router.get(
    "/notifications/meta",
    route(async (req, res) => {
      const user = await assertGuest(req);
      const snap = await db().doc(`users/${user.uid}/meta/notifications`).get();
      res.json({
        meta: snap.data() || { sequence: 0, unread: 0, readThrough: 0 },
      });
    }),
  );
  router.get(
    "/notifications",
    route(async (req, res) => {
      const user = await assertGuest(req);
      res.json(
        await page(
          db().collection(`users/${user.uid}/notifications`),
          req.query,
          ["notifications", user.uid],
          "sequence",
          "desc",
          false,
          (id, d) => ({
            ...d,
            id,
            createdAt: iso(d.createdAt),
            readAt: iso(d.readAt),
          }),
          20,
        ),
      );
    }),
  );
  router.post(
    "/notifications/read-all",
    route(async (req, res) => {
      const user = await assertGuest(req);
      res.json({ meta: await readNotification(user.uid, undefined, true) });
    }),
  );
  router.post(
    "/notifications/:id/read",
    route(async (req, res) => {
      const user = await assertGuest(req);
      res.json({ meta: await readNotification(user.uid, id(req.params.id), true) });
    }),
  );
  return router;
}
