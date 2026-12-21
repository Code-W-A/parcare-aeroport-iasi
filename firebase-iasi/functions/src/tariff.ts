/**
 * Parking tariff shared by the API, the admin and the mobile app. sync-contracts.cjs copies
 * this file to next-js/demo/lib and expo-mobile-app/lib/foundation, so the three always
 * compute the same price: keep it free of imports and edit only this copy.
 *
 * A stay is billed by calendar days, as on the website: the drop-off day, the pick-up day
 * and every day between count, whatever the hours (see calendarDays).
 * A tariff is a price table with one total for every stay length from 1 to
 * TARIFF_TABLE_DAYS days. Every day past the table costs dailyRateBani, a price
 * per day the administrator sets. Before an administrator saves a table, dailyRateBani is
 * the single rate per day.
 * Amounts are whole bani (1 leu = 100 bani).
 */
export const TARIFF_TABLE_DAYS = 30;
/** 1.000.000 lei, the largest price accepted for a row. */
export const MAX_TARIFF_BANI = 100_000_000;

export type Tariff = { dailyRateBani: number; priceTableBani?: number[] };
export type TariffProblem = {
  /** Stay length (1-based row) the message is about; null for the whole table. */
  day: number | null;
  message: string;
};

export function hasPriceTable(tariff: Pick<Tariff, "priceTableBani">) {
  return Array.isArray(tariff.priceTableBani) && tariff.priceTableBani.length > 0;
}

/** "1 zi", "3 zile", "20 de zile". */
export function daysLabel(days: number) {
  const lastTwo = days % 100;
  return days === 1
    ? "1 zi"
    : lastTwo === 0 || lastTwo >= 20
      ? `${days} de zile`
      : `${days} zile`;
}

/**
 * The last row's price per day, rounded to bani: the suggested price of a day past the
 * table, and what it cost before the administrator could set one.
 */
export function extraDayBani(table: readonly number[]) {
  return Math.round(table[table.length - 1] / table.length);
}

/**
 * Days billed for a stay, as the website counts them: every calendar day it touches, the
 * drop-off and pick-up days included. Takes the local dates as "YYYY-MM-DD".
 */
export function calendarDays(arrivalDay: string, departureDay: string) {
  const utc = (day: string) =>
    Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
  return Math.max(1, Math.round((utc(departureDay) - utc(arrivalDay)) / 86_400_000) + 1);
}

/** Price before any discount of a stay billed as `days` days. */
export function listPriceBani(days: number, tariff: Tariff) {
  if (!Number.isInteger(days) || days < 1)
    throw new RangeError("A stay lasts at least one whole day.");
  const table = tariff.priceTableBani;
  if (!table || !table.length) return days * tariff.dailyRateBani;
  if (days <= table.length) return table[days - 1];
  return table[table.length - 1] + (days - table.length) * tariff.dailyRateBani;
}

/**
 * Lowest price per day of any stay, in bani with decimals: the "de la … lei / zi" figure.
 * Past the table the price per day only approaches dailyRateBani, which is included.
 */
export function fromDailyBani(tariff: Tariff) {
  const table = tariff.priceTableBani;
  if (!table || !table.length) return tariff.dailyRateBani;
  return Math.min(
    tariff.dailyRateBani,
    ...table.map((total, index) => total / (index + 1)),
  );
}

/** A percentage of an amount, rounded to the ban: what a payment-method discount takes off. */
export function percentOfBani(amountBani: number, percent: number) {
  return Math.round((amountBani * percent) / 100);
}

/**
 * What remains to pay when `freeDays` of a `days`-long stay are free: the stay's average
 * price per day for the days left. With a single daily rate this is the rate times those days.
 */
export function billableAfterFreeDays(subtotalBani: number, days: number, freeDays: number) {
  if (freeDays <= 0) return subtotalBani;
  if (freeDays >= days) return 0;
  return Math.round((subtotalBani * (days - freeDays)) / days);
}

/** Why a price table cannot be saved; empty when it can. */
export function priceTableProblems(table: unknown): TariffProblem[] {
  if (!Array.isArray(table) || table.length !== TARIFF_TABLE_DAYS)
    return [
      {
        day: null,
        message: `Completează prețul pentru fiecare durată, de la 1 la ${TARIFF_TABLE_DAYS} de zile.`,
      },
    ];
  const problems: TariffProblem[] = [];
  table.forEach((value: unknown, index) => {
    const day = index + 1;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > MAX_TARIFF_BANI
    )
      problems.push({
        day,
        message: `Prețul pentru ${daysLabel(day)} trebuie să fie între 0,01 și 1.000.000 lei.`,
      });
    else {
      const previous = table[index - 1];
      if (typeof previous === "number" && Number.isFinite(previous) && value < previous)
        problems.push({
          day,
          message: `Prețul pentru ${daysLabel(day)} nu poate fi mai mic decât cel pentru ${daysLabel(day - 1)}.`,
        });
    }
  });
  return problems;
}
