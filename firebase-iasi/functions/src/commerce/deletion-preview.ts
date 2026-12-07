import { getFirestore } from "firebase-admin/firestore";
import { ApiError } from "../access";

function paymentNeedsReview(data: FirebaseFirestore.DocumentData) {
  return data.paymentStatus === "paid_online" ||
    data.bookingStatus === "pending_payment" ||
    Boolean(data.stripePaymentIntentId);
}

function bookingSummary(id: string, data: FirebaseFirestore.DocumentData) {
  return {
    id,
    code: data.code || id,
    licensePlate: data.licensePlate || "",
    revision: data.revision,
    paymentNeedsReview: paymentNeedsReview(data),
  };
}

export async function previewBookingDeletion(id: string) {
  const booking = await getFirestore().doc(`bookings/${id}`).get();
  if (!booking.exists) throw new ApiError(404, "NOT_FOUND", "Rezervarea nu există.");
  return { booking: bookingSummary(booking.id, booking.data()!) };
}

export async function previewCustomerDeletion(id: string) {
  const db = getFirestore();
  const customer = await db.doc(`customers/${id}`).get();
  if (!customer.exists) throw new ApiError(404, "NOT_FOUND", "Clientul nu există.");
  const bookings = await db.collection("bookings").where("customerId", "==", id).get();
  const items = bookings.docs.map((booking) => bookingSummary(booking.id, booking.data()));
  return {
    customer: {
      id: customer.id,
      name: customer.get("name") || "",
      revision: customer.get("revision"),
      hasMobileAccount: Boolean(customer.get("ownerUid")),
    },
    bookingCount: items.length,
    blockedBookings: items.filter((booking) => booking.paymentNeedsReview),
  };
}
