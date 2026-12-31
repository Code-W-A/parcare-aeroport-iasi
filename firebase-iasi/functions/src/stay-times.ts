/**
 * Bookings of the public site have days, but no hours at the car park. Such a stay covers its whole
 * days, so the technical hours below only serve occupancy and are never shown as agreed hours.
 */
export const dayStart = "00:00";
export const dayEnd = "23:59";
export type StayKind = "arrival" | "departure";
export type StayTimes = {
  arrival: string;
  departure: string;
  /** True while the hour is technical. Setting a real hour clears it. */
  arrivalEstimated?: boolean;
  departureEstimated?: boolean;
};
export const isEstimated = (stay: StayTimes, kind: StayKind) => !!stay[`${kind}Estimated`];
/** What may be shown: the day alone while the hour is technical. */
export const shownTime = (stay: StayTimes, kind: StayKind) =>
  isEstimated(stay, kind) ? stay[kind].slice(0, 10) : stay[kind];
/** Local time after which the movement is late: the end of the day while the hour is technical. */
export const lateAfter = (stay: StayTimes, kind: StayKind) =>
  isEstimated(stay, kind) ? `${stay[kind].slice(0, 10)}T${dayEnd}` : stay[kind];
/** The marks after an edit: a side stays estimated until its hour is changed. */
export function estimatesAfter(old: StayTimes, edit: Pick<StayTimes, StayKind>) {
  const marks: Pick<StayTimes, "arrivalEstimated" | "departureEstimated"> = {};
  for (const kind of ["arrival", "departure"] as const)
    if (old[`${kind}Estimated`] !== undefined)
      marks[`${kind}Estimated`] = isEstimated(old, kind) && old[kind].slice(11) === edit[kind].slice(11);
  return marks;
}
