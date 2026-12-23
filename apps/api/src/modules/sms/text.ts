/**
 * Text helpers: Celcom takes GSM 03.38 (7-bit) text only. A message of up to 160 characters is one segment; a longer one is
 * 153 characters per segment. A message is capped at 3 segments, cut with "...".
 */
const GSM_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ" + "ÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
/** Extension table: each of these is two septets. */
const GSM_EXTENDED = "^{}\\[~]|€";
const BASIC = new Set(GSM_BASIC);
const EXTENDED = new Set(GSM_EXTENDED);

export const SMS_SINGLE_SEGMENT = 160;
export const SMS_MULTI_SEGMENT = 153;
export const SMS_MAX_SEGMENTS = 3;
export const SMS_MAX_SEPTETS = SMS_MAX_SEGMENTS * SMS_MULTI_SEGMENT; // 459

const REPLACEMENTS: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B\u2032]/g, "'"],
  [/[\u201C\u201D\u201E\u201F\u2033]/g, '"'],
  [/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-"],
  [/\u2026/g, "..."],
  [/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\t]/g, " "],
  [/[\u200B-\u200D\uFEFF]/g, ""],
  [/\u2022/g, "*"],
];

/** Smart quotes, dashes, the ellipsis and non-breaking spaces become ASCII; every other character outside GSM 03.38 is dropped. */
export function cleanToGsm7(input: string): string {
  let s = input.normalize("NFC");
  for (const [re, to] of REPLACEMENTS) s = s.replace(re, to);
  let out = "";
  for (const ch of s) if (BASIC.has(ch) || EXTENDED.has(ch)) out += ch;
  return out;
}

function septets(ch: string): number {
  return EXTENDED.has(ch) ? 2 : 1;
}

/** Length in GSM septets (extension characters count twice). */
export function gsmLength(clean: string): number {
  let n = 0;
  for (const ch of clean) n += septets(ch);
  return n;
}

export function segmentCount(clean: string): number {
  const n = gsmLength(clean);
  if (n === 0) return 0;
  return n <= SMS_SINGLE_SEGMENT ? 1 : Math.ceil(n / SMS_MULTI_SEGMENT);
}

export interface PreparedSmsBody {
  body: string;
  segments: number;
  truncated: boolean;
}

/** Cleans, trims and caps a message at 3 segments (459 septets); a longer one is cut and ends with "...". */
export function prepareSmsBody(input: string): PreparedSmsBody {
  const clean = cleanToGsm7(input).trim();
  if (gsmLength(clean) <= SMS_MAX_SEPTETS) return { body: clean, segments: segmentCount(clean), truncated: false };
  const budget = SMS_MAX_SEPTETS - 3;
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const w = septets(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  const body = `${out.trimEnd()}...`;
  return { body, segments: segmentCount(body), truncated: true };
}
