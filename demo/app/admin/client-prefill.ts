import { detailErrors, emptyDetails } from "../../lib/booking-details";
import { staffRequest } from "../../lib/foundation";
import type { BookingRecord, CustomerProfile, Page } from "../../lib/foundation-contracts";
import { formatPlate, plateKey, validPlate } from "../../lib/license-plate";

const billingFields = ["address", "country", "county", "city", "postalCode"] as const;
const companyFields = ["company", "companyVAT", "companyReg", "companyAddress"] as const;

export function prefillCustomerProfile(profile: CustomerProfile, bookings: BookingRecord[]): CustomerProfile {
  let draft = { ...profile };
  for (const booking of bookings) {
    const details = booking.customerDetails;
    const plate = booking.licensePlate || "";
    const hasPlate = validPlate(plate);
    const matchingPlate = plateKey(plate);
    if (details) {
      let billing = draft.savedBilling;
      if (!billing && (details.address?.trim() || details.county?.trim() || details.city?.trim() || details.company?.trim())) {
        const { billingType = "individual" } = details;
        billing = {
          billingType, address: "", country: "", county: "", city: "", postalCode: "",
          company: "", companyVAT: "", companyReg: "", companyAddress: "",
        };
      }
      if (billing) {
        billing = { ...billing };
        for (const field of billingFields) {
          if (!billing[field]?.trim() && details[field]?.trim()) billing[field] = details[field];
        }
        if (billing.billingType === "company" && details.billingType === "company") {
          for (const field of companyFields) {
            if (!billing[field]?.trim() && details[field]?.trim()) billing[field] = details[field];
          }
        }
      }
      const cars = hasPlate && draft.cars.length === 0 && details.carModel?.trim() && details.carType?.trim()
        ? [{ id: crypto.randomUUID(), plate: formatPlate(plate), model: details.carModel, type: details.carType }]
        : draft.cars.map((car) => hasPlate && plateKey(car.plate) === matchingPlate ? {
            ...car, model: car.model?.trim() ? car.model : details.carModel || "",
            type: car.type?.trim() ? car.type : details.carType || "",
          } : car);
      draft = {
        ...draft,
        firstName: draft.firstName?.trim() ? draft.firstName : details.firstName || "",
        lastName: draft.lastName?.trim() ? draft.lastName : details.lastName || "",
        email: draft.email?.trim() ? draft.email : details.email || "",
        savedBilling: billing,
        cars,
        preferredCarId: draft.preferredCarId || cars[0]?.id || null,
      };
    }
    if (!draft.phone?.trim() && booking.phone?.trim()) draft.phone = booking.phone;
  }
  return draft;
}

export async function loadCustomerProfileForEdit(customerId: string): Promise<CustomerProfile> {
  const path = `/admin/customers/${customerId}`;
  const { profile } = await staffRequest<{ profile?: CustomerProfile }>(path);
  if (!profile) throw new Error("Editorul fișei clientului nu este disponibil în versiunea curentă a serviciului.");
  if (profile.complete) return profile;

  let draft = profile;
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: "20" });
    if (cursor) query.set("cursor", cursor);
    let history: Page<BookingRecord>;
    try {
      history = await staffRequest<Page<BookingRecord>>(`${path}/bookings?${query}`);
    } catch {
      return draft;
    }
    draft = prefillCustomerProfile(draft, history.items);
    cursor = history.nextCursor;

    const { savedBilling, firstName, lastName, email, phone, cars } = draft;
    const details = {
      ...emptyDetails("", email, savedBilling),
      firstName,
      lastName,
      carModel: cars[0]?.model || "",
      carType: cars[0]?.type || "",
    };
    if (savedBilling && phone.trim() && cars.every((car) => car.model?.trim() && car.type?.trim()) &&
        !Object.keys(detailErrors(details)).length) break;
  } while (cursor);
  return draft;
}
