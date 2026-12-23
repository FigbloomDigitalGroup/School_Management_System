import type { Tx } from "../../db/sql.js";
import { conflict, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";

/**
 * Automatic admission numbers (migration 208): a school gives the API its format by example, the last admission number it gave
 * ("KR-1042"), and from then on a learner added without a number gets the next one ("KR-1043"). Off until the school administrator turns
 * it on; a number the office types is always kept. A number already on the roster (typed by hand, imported, an archived learner's) is
 * skipped, and numbers are never reused.
 */

/** The longest admission number the roster takes (migration 006). */
const ADMISSION_NO_MAX = 32;
export const PREFIX_MAX = 16;
export const DIGITS_MAX = 12;
export const NEXT_NUMBER_MAX = 999_999_999_999;

export interface AdmissionFormat {
  prefix: string;
  digits: number;
}

export interface ParsedLastAdmissionNo extends AdmissionFormat {
  /** The running number of the example (KR-1042 gives 1042). May be 0: "KR-0000" makes the first one KR-0001. */
  last_number: number;
}

/** The roster's own pattern: the prefix most learners' numbers share, and the highest number with it. */
export interface RosterPattern {
  prefix: string;
  digits: number;
  highest_number: number;
  highest_admission_no: string;
  learners: number;
}

export interface AdmissionNumbering {
  /** Whether the API fills in a blank admission number. */
  enabled: boolean;
  /** false until the school has saved the setting once: then prefix, digits and next_number are only defaults. */
  configured: boolean;
  prefix: string;
  digits: number;
  next_number: number;
  /** The number the next learner added without one would get now (taken numbers skipped); null while it is off. Not reserved. */
  next_admission_no: string | null;
  /** The example the school gave, as it stands now: the number before next_number ("KR-1042"); null until configured. */
  last_admission_no: string | null;
  /** What the roster's numbers look like, to suggest where to carry on from; null when no learner's number ends in digits. */
  roster_pattern: RosterPattern | null;
  updated_at: string | null;
}

/** prefix + n, zero-padded to at least `digits` digits; a number that outgrows the padding keeps every digit. */
export function formatAdmissionNo(format: AdmissionFormat, n: number): string {
  const text = String(n);
  return `${format.prefix}${text.length >= format.digits ? text : text.padStart(format.digits, "0")}`;
}

const TRAILING_NUMBER = /^(.*?)(\d+)$/;
/** The spreadsheet formula characters an admission number may not start with (as learners.ts hasFormulaTrigger; kept here to avoid an import cycle). */
const FORMULA_START = /^[=+\-@\t\r]/;
const hasFormulaTrigger = (s: string): boolean => FORMULA_START.test(s);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Reads the school's example ("KR-1042") into its format: everything before the trailing digits is the prefix, the trailing digits are
 * the last number and their count is the padding. Throws a validation error a person can act on.
 */
export function parseLastAdmissionNo(raw: string): ParsedLastAdmissionNo {
  const text = (raw ?? "").trim();
  if (!text) throw validationError("Give the last admission number your school gave, for example KR-1042");
  if (CONTROL.test(text)) throw validationError("The last admission number has a character that is not allowed");
  if ([...text].length > ADMISSION_NO_MAX) throw validationError(`An admission number has at most ${ADMISSION_NO_MAX} characters`);
  if (hasFormulaTrigger(text)) throw validationError("An admission number cannot start with =, +, - or @");
  const m = TRAILING_NUMBER.exec(text);
  if (!m) throw validationError("The last admission number must end in its number, for example KR-1042");
  const prefix = m[1]!;
  const digitsText = m[2]!;
  if (prefix !== prefix.trimEnd()) throw validationError("Put no space just before the number (KR-1042, not KR- 1042)");
  if ([...prefix].length > PREFIX_MAX) throw validationError(`The part before the number has at most ${PREFIX_MAX} characters`);
  if (digitsText.length > DIGITS_MAX) throw validationError(`The number has at most ${DIGITS_MAX} digits`);
  const last = Number(digitsText);
  if (!Number.isSafeInteger(last) || last + 1 > NEXT_NUMBER_MAX) throw validationError("That number is too large to carry on from");
  return { prefix, digits: digitsText.length, last_number: last };
}

/** The roster's admission numbers (all of them: archived learners keep theirs), as stored. */
async function rosterNumbers(tx: Tx, tenantId: string): Promise<string[]> {
  const r = await tx.query<{ admission_no: string }>(`SELECT admission_no FROM learners WHERE tenant_id = $1`, [tenantId]);
  return r.rows.map((x) => x.admission_no.trim());
}

/** The prefix most learners share (ties: the one reaching the highest number), with its highest number. Exported for tests. */
export function rosterPatternOf(numbers: readonly string[]): RosterPattern | null {
  interface Group { prefix: string; learners: number; highest: number; highestText: string; digitsText: string }
  const groups = new Map<string, Group>();
  for (const raw of numbers) {
    const m = TRAILING_NUMBER.exec(raw.trim());
    if (!m || m[2]!.length > DIGITS_MAX) continue;
    const prefix = m[1]!;
    if (prefix !== prefix.trimEnd() || [...prefix].length > PREFIX_MAX || hasFormulaTrigger(prefix) || CONTROL.test(prefix)) continue;
    const n = Number(m[2]!);
    const g = groups.get(prefix);
    if (!g) {
      groups.set(prefix, { prefix, learners: 1, highest: n, highestText: raw.trim(), digitsText: m[2]! });
    } else {
      g.learners += 1;
      if (n > g.highest) Object.assign(g, { highest: n, highestText: raw.trim(), digitsText: m[2]! });
    }
  }
  let best: Group | null = null;
  for (const g of groups.values()) {
    if (!best || g.learners > best.learners || (g.learners === best.learners && g.highest > best.highest)) best = g;
  }
  if (!best) return null;
  return {
    prefix: best.prefix,
    digits: best.digitsText.length,
    highest_number: best.highest,
    highest_admission_no: best.highestText,
    learners: best.learners,
  };
}

/** The numbers from `from` on that are not taken, `count` of them; throws when the format runs out of room. */
function freeNumbers(format: AdmissionFormat, from: number, count: number, taken: ReadonlySet<string>): { numbers: string[]; next: number } {
  const out: string[] = [];
  let n = from;
  while (out.length < count) {
    const candidate = formatAdmissionNo(format, n);
    if (n > NEXT_NUMBER_MAX || [...candidate].length > ADMISSION_NO_MAX) {
      throw conflict("Automatic admission numbers have run out in this format: change the format under School settings");
    }
    if (!taken.has(candidate.toLowerCase())) out.push(candidate);
    n += 1;
  }
  return { numbers: out, next: n };
}

interface SettingRow {
  enabled: boolean;
  prefix: string;
  digits: number;
  next_number: string | number;
  updated_at: Date | string;
}

const DEFAULT_FORMAT = { prefix: "", digits: 4, next_number: 1 };

async function readSetting(tx: Tx, tenantId: string, lock = false): Promise<SettingRow | null> {
  const r = await tx.query<SettingRow>(
    `SELECT enabled, prefix, digits, next_number, updated_at
       FROM learner_admission_numbering
      WHERE tenant_id = $1${lock ? " FOR UPDATE" : ""}`,
    [tenantId],
  );
  return r.rows[0] ?? null;
}

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

/** The setting as the screens read it, with the next number it would give now and the roster's pattern. */
export async function getAdmissionNumbering(tx: Tx, tenantId: string): Promise<AdmissionNumbering> {
  const row = await readSetting(tx, tenantId);
  const numbers = await rosterNumbers(tx, tenantId);
  const roster_pattern = rosterPatternOf(numbers);
  if (!row) {
    return {
      enabled: false, configured: false, ...DEFAULT_FORMAT,
      next_admission_no: null, last_admission_no: null, roster_pattern, updated_at: null,
    };
  }
  const format = { prefix: row.prefix, digits: Number(row.digits) };
  const nextNumber = Number(row.next_number);
  let next_admission_no: string | null = null;
  if (row.enabled) {
    try {
      next_admission_no = freeNumbers(format, nextNumber, 1, new Set(numbers.map((x) => x.toLowerCase()))).numbers[0]!;
    } catch {
      next_admission_no = null;
    }
  }
  return {
    enabled: row.enabled,
    configured: true,
    prefix: format.prefix,
    digits: format.digits,
    next_number: nextNumber,
    next_admission_no,
    last_admission_no: formatAdmissionNo(format, nextNumber - 1),
    roster_pattern,
    updated_at: iso(row.updated_at),
  };
}

/** Whether a blank admission number will be filled in (a cheap read for "add learner" and the CSV preview). */
export async function admissionNumberingOn(tx: Tx, tenantId: string): Promise<boolean> {
  const r = await tx.query<{ enabled: boolean }>(`SELECT enabled FROM learner_admission_numbering WHERE tenant_id = $1`, [tenantId]);
  return r.rows[0]?.enabled === true;
}

/**
 * Gives out the next `count` free admission numbers, in order, and moves the counter past them. The setting row is locked until the
 * caller's transaction ends, so concurrent admissions wait for each other; a rolled-back admission gives its number back. Throws a
 * validation error when the school has not turned automatic numbers on (the caller must then ask for a number).
 */
export async function allocateAdmissionNos(
  tx: Tx,
  tenantId: string,
  count: number,
  /** Numbers about to be used by the same request (an import's typed numbers), lower-cased: never given out. */
  alsoTaken: Iterable<string> = [],
): Promise<string[]> {
  if (count <= 0) return [];
  const row = await readSetting(tx, tenantId, true);
  if (!row || !row.enabled) throw validationError("admission_no is required");
  const format = { prefix: row.prefix, digits: Number(row.digits) };
  const taken = new Set((await rosterNumbers(tx, tenantId)).map((x) => x.toLowerCase()));
  for (const t of alsoTaken) taken.add(t.trim().toLowerCase());
  const { numbers, next } = freeNumbers(format, Number(row.next_number), count, taken);
  if (next > NEXT_NUMBER_MAX) {
    // the last free number was the very last one: keep the counter in range; the next request finds nothing and says so
    await tx.query(`UPDATE learner_admission_numbering SET next_number = $2 WHERE tenant_id = $1`, [tenantId, NEXT_NUMBER_MAX]);
  } else {
    await tx.query(`UPDATE learner_admission_numbering SET next_number = $2 WHERE tenant_id = $1`, [tenantId, next]);
  }
  return numbers;
}

export async function allocateAdmissionNo(tx: Tx, tenantId: string): Promise<string> {
  return (await allocateAdmissionNos(tx, tenantId, 1))[0]!;
}

/**
 * Saves the setting. `last_admission_no` (the school's example) sets the format and where to carry on from; left out, the saved format
 * is kept and only `enabled` changes. Turning it on needs a format: the first save must give one.
 */
export async function saveAdmissionNumbering(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; enabled: boolean; lastAdmissionNo?: string | null; ip?: string | null },
): Promise<AdmissionNumbering> {
  const current = await readSetting(tx, input.tenantId, true);
  const given = input.lastAdmissionNo != null && input.lastAdmissionNo.trim() !== "" ? parseLastAdmissionNo(input.lastAdmissionNo) : null;
  if (!given && !current && input.enabled) {
    throw validationError("Give the last admission number your school gave, for example KR-1042");
  }
  const prefix = given ? given.prefix : current ? current.prefix : DEFAULT_FORMAT.prefix;
  const digits = given ? given.digits : current ? Number(current.digits) : DEFAULT_FORMAT.digits;
  const nextNumber = given ? given.last_number + 1 : current ? Number(current.next_number) : DEFAULT_FORMAT.next_number;

  await tx.query(
    `INSERT INTO learner_admission_numbering (tenant_id, enabled, prefix, digits, next_number, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (tenant_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       prefix = EXCLUDED.prefix,
       digits = EXCLUDED.digits,
       next_number = EXCLUDED.next_number,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [input.tenantId, input.enabled, prefix, digits, nextNumber, input.actorUserId],
  );

  await recordSecurityEvent(tx, {
    eventType: "directory.admission_numbering.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip ?? null,
    detail: {
      enabled: input.enabled,
      prefix,
      digits,
      nextNumber,
      previous: current
        ? { enabled: current.enabled, prefix: current.prefix, digits: Number(current.digits), nextNumber: Number(current.next_number) }
        : null,
    },
  });
  return getAdmissionNumbering(tx, input.tenantId);
}
