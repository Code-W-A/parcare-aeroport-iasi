// Romanian civilian plates have a county, two digits and three letters.
// Bucharest also issues plates with three digits.
const countyCodes = new Set(
  "AB AG AR BC BH BN BR BT BV BZ CJ CL CS CT CV DB DJ GJ GL GR HD HG HR IF IL IS MH MM MS NT OT PH SB SJ SM SV TL TM TR VL VN VS".split(" "),
);

export const plateError = "Completează un număr de înmatriculare valid (3–15 caractere).";

export function plateKey(value: string): string {
  return value.toUpperCase().replace(/[\s-]/g, "");
}

export function formatPlate(value: string): string {
  const display = value.trim().toUpperCase().replace(/ +/g, " ");
  const match = /^([A-Z]{1,2})(\d{2,3})([A-Z]{3})$/.exec(plateKey(display));
  if (!match) return display;
  const [, county, digits, letters] = match;
  if (county === "B" || (countyCodes.has(county) && digits.length === 2))
    return [county, digits, letters].join(" ");
  return display;
}

export function validPlate(value: string): boolean {
  const text = value.trim();
  return /^[\p{L}\d][\p{L}\d -]{1,13}[\p{L}\d]$/u.test(text) && /\d/.test(text) && formatPlate(text).length <= 15;
}
