import { validationError } from "../../http/errors.js";
import { isRealCalendarDate, uuidString } from "../../http/schemas.js";
import { parsePage, type PageInput } from "../academics/pagination.js";

/**
 * Query parameters of the four sick-bay and medication lists (docs/SICK-BAY-LISTS.md). The route layer calls these AFTER the
 * permission check, so a refused caller always learns 403 and never a 400. Every list is strict: a parameter that is not named
 * here is a 400, because a misspelt filter (`learner_id` for `learnerId`) that is silently ignored would answer with every
 * learner's health rows instead of one learner's.
 */

/** The longest period a date-range list answers, counting both the first and the last day. */
export const MAX_LIST_DAYS = 366;
/** The earliest and latest days accepted: a range outside these cannot be turned into instants (date + 1 would overflow). */
export const MIN_LIST_DAY = "1900-01-01";
export const MAX_LIST_DAY = "2999-12-31";

export const VISIT_LIST_STATUSES = ["all", "open", "closed"] as const;
export type VisitListStatus = (typeof VISIT_LIST_STATUSES)[number];

/** `medication_authorizations.status` (migration 092 check constraint). */
export const AUTHORIZATION_STATUSES = ["draft", "pending_consent", "approved", "rejected", "expired", "revoked"] as const;
export type AuthorizationStatus = (typeof AUTHORIZATION_STATUSES)[number];

/** `medication_authorizations.guardian_consent_status` (migration 092 check constraint). */
export const CONSENT_STATUSES = ["pending", "granted", "declined", "revoked"] as const;
export type ConsentStatus = (typeof CONSENT_STATUSES)[number];

const PAGE_PARAMS = ["limit", "cursor", "sort"] as const;

function asRecord(query: unknown): Record<string, unknown> {
  return (query ?? {}) as Record<string, unknown>;
}

/** Refuses any query key that is not in `allowed` (plus the paging keys, which `parsePage` itself checks). */
export function assertKnownQuery(query: unknown, allowed: readonly string[]): void {
  for (const key of Object.keys(asRecord(query))) {
    if (allowed.includes(key) || (PAGE_PARAMS as readonly string[]).includes(key)) continue;
    throw validationError(`${key} is not a parameter of this endpoint`, [
      { field: key, code: "unknown_parameter", message: "Unknown parameter" },
    ]);
  }
}

function optionalValue(query: Record<string, unknown>, field: string): string | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") throw validationError(`${field} must be a single, non-empty value`);
  return value;
}

function dayNumber(day: string): number {
  return Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) / 86_400_000;
}

function requiredDay(query: Record<string, unknown>, field: "from" | "to"): string {
  const value = optionalValue(query, field);
  if (value === undefined) throw validationError(`${field} is required (YYYY-MM-DD)`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !isRealCalendarDate(value)) {
    throw validationError(`${field} must be a real date in YYYY-MM-DD form`);
  }
  if (value < MIN_LIST_DAY || value > MAX_LIST_DAY) {
    throw validationError(`${field} must be between ${MIN_LIST_DAY} and ${MAX_LIST_DAY}`);
  }
  return value;
}

/** `from` and `to` (school calendar days, both inclusive): both required, in order, and at most MAX_LIST_DAYS apart. */
export function parseDayRange(query: unknown): { from: string; to: string } {
  const q = asRecord(query);
  const from = requiredDay(q, "from");
  const to = requiredDay(q, "to");
  if (from > to) throw validationError("from must be on or before to");
  if (dayNumber(to) - dayNumber(from) + 1 > MAX_LIST_DAYS) {
    throw validationError(`Ask for at most ${MAX_LIST_DAYS} days at a time`);
  }
  return { from, to };
}

function optionalLearnerId(query: Record<string, unknown>): string | undefined {
  const value = optionalValue(query, "learnerId");
  if (value === undefined) return undefined;
  if (!uuidString.safeParse(value).success) throw validationError("learnerId must be a UUID");
  return value;
}

function optionalOneOf<T extends string>(query: Record<string, unknown>, field: string, allowed: readonly T[]): T | undefined {
  const value = optionalValue(query, field);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw validationError(`${field} must be one of ${allowed.join(", ")}`);
  return value as T;
}

export interface VisitListQuery {
  from: string;
  to: string;
  learnerId?: string;
  status: VisitListStatus;
}

export function parseVisitListQuery(query: unknown): VisitListQuery {
  assertKnownQuery(query, ["from", "to", "learnerId", "status"]);
  const q = asRecord(query);
  return { ...parseDayRange(q), learnerId: optionalLearnerId(q), status: optionalOneOf(q, "status", VISIT_LIST_STATUSES) ?? "all" };
}

export interface AuthorizationListQuery {
  status?: AuthorizationStatus;
  consent?: ConsentStatus;
  learnerId?: string;
}

export function parseAuthorizationListQuery(query: unknown): AuthorizationListQuery {
  assertKnownQuery(query, ["status", "consent", "learnerId"]);
  const q = asRecord(query);
  return {
    status: optionalOneOf(q, "status", AUTHORIZATION_STATUSES),
    consent: optionalOneOf(q, "consent", CONSENT_STATUSES),
    learnerId: optionalLearnerId(q),
  };
}

export interface ScheduleListQuery {
  learnerId?: string;
  active?: boolean;
}

export function parseScheduleListQuery(query: unknown): ScheduleListQuery {
  assertKnownQuery(query, ["learnerId", "active"]);
  const q = asRecord(query);
  const active = optionalOneOf(q, "active", ["true", "false"] as const);
  return { learnerId: optionalLearnerId(q), active: active === undefined ? undefined : active === "true" };
}

export interface AdministrationListQuery {
  from: string;
  to: string;
  learnerId?: string;
}

export function parseAdministrationListQuery(query: unknown): AdministrationListQuery {
  assertKnownQuery(query, ["from", "to", "learnerId"]);
  const q = asRecord(query);
  return { ...parseDayRange(q), learnerId: optionalLearnerId(q) };
}

/** The medical stock picker pages 200 at a time unless asked for fewer: a school has a few dozen medical lines, and a picker wants them all in one go. */
export const MEDICAL_STOCK_DEFAULT_LIMIT = 200;

/** `limit` and `cursor` only (strict, like the lists above); a missing limit is 200, not the usual 50. */
export function parseMedicalStockQuery(query: unknown): PageInput {
  assertKnownQuery(query, []);
  const page = parsePage(query);
  const limit = asRecord(query).limit;
  return limit === undefined || limit === null || limit === "" ? { ...page, limit: MEDICAL_STOCK_DEFAULT_LIMIT } : page;
}

/**
 * SQL: `column` (a timestamptz) falls on a school day from `$fromParam` to `$toParam`, both inclusive, in the school's own
 * time zone (`tenants.timezone`, default Africa/Nairobi, the same clock as `schoolToday`). The school is `$1`. The second
 * bound is the start of the day AFTER `to`, so a time of 23:59 on the last day is in and midnight is out.
 */
export function inSchoolDays(column: string, fromParam: number, toParam: number): string {
  const zone = `COALESCE((SELECT t.timezone FROM public.tenants t WHERE t.id = $1), 'Africa/Nairobi')`;
  return `${column} >= (($${fromParam}::date)::timestamp AT TIME ZONE ${zone})
      AND ${column} < ((($${toParam}::date + 1))::timestamp AT TIME ZONE ${zone})`;
}
