// Romanian civilian plates have a county, two digits and three letters.
// Bucharest also issues plates with three digits.
const countyCodes = new Set(
  "AB AG AR BC BH BN BR BT BV BZ CJ CL CS CT CV DB DJ GJ GL GR HD HG HR IF IL IS MH MM MS NT OT PH SB SJ SM SV TL TM TR VL VN VS".split(" "),
);

export const plateError = "Completează un număr de înmatriculare valid (3–15 caractere).";

/** Letters and digits only, so dots, spaces and case never create a different plate. */
export function plateKey(value: string): string {
  return value.toUpperCase().replace(/[^\p{L}\d]/gu, "");
}

function cleanedPlate(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^\p{L}\d -]/gu, "")
    .replace(/ {2,}/g, " ")
    .replace(/-{2,}/g, "-");
}

function romanianPlate(key: string): string | null {
  const match = /^([A-Z]{1,2})(\d{2,3})([A-Z]{3})$/.exec(key);
  if (!match) return null;
  const [, county, digits, letters] = match;
  if (county === "B" || (countyCodes.has(county) && digits.length === 2))
    return [county, digits, letters].join(" ");
  return null;
}

export function formatPlate(value: string): string {
  return romanianPlate(plateKey(value)) ?? cleanedPlate(value).replace(/^[ -]+|[ -]+$/g, "");
}

/** Same result as formatPlate, but keeps a trailing space or hyphen while the plate is still incomplete. */
export function plateInput(value: string): string {
  const cleaned = cleanedPlate(value);
  const canonical = romanianPlate(plateKey(cleaned));
  if (canonical) return canonical;
  const trimmed = cleaned.replace(/^[ -]+|[ -]+$/g, "");
  return /[ -]$/.test(cleaned) ? trimmed + cleaned.slice(-1) : trimmed;
}

export function validPlate(value: string): boolean {
  const text = formatPlate(value);
  return /^[\p{L}\d][\p{L}\d -]{1,13}[\p{L}\d]$/u.test(text) && /\d/.test(text) && text.length <= 15;
}
