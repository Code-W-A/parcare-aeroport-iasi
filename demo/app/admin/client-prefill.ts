import { emptyDetails, type CustomerDetails } from "../../lib/booking-details";
import type {
  BookingInput,
  BookingRecord,
  LoyaltyRecord,
} from "../../lib/foundation-contracts";

export function prefillBookingFromCustomer(
  customer: LoyaltyRecord,
  booking?: BookingRecord,
): BookingInput {
  const details: CustomerDetails = booking?.customerDetails
    ? { ...booking.customerDetails, orderNotes: "" }
    : emptyDetails(customer.name, customer.email);
  if (!details.email) details.email = customer.email;
  const name =
    `${details.firstName} ${details.lastName}`.trim() ||
    booking?.name ||
    customer.name;
  return {
    customerDetails: details,
    name,
    phone: booking?.phone || customer.phone,
    licensePlate: booking?.licensePlate || "",
    flight: "",
    arrival: "",
    departure: "",
  };
}
