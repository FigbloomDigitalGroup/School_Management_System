import type { IdentityDb, Tx } from "../../db/sql.js";
import { notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";

/**
 * Decision #1: Shared Kenya public-holiday calendar plus per-school custom days off.
 */
export const DAY_OFF_KINDS = ["school_holiday", "mid_term", "closure", "other"] as const;
export type DayOffKind = (typeof DAY_OFF_KINDS)[number];

export interface PublicHoliday {
  id: string;
  country_code: string;
  holiday_date: string;
  name: string;
  created_at: string;
}

export interface SchoolDayOff {
  id: string;
  tenant_id: string;
  starts_on: string;
  ends_on: string;
  name: string;
  kind: DayOffKind;
  created_at: string;
  archived_at: string | null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function assertHolidayDate(value: string, field: string): string {
  if (!ISO_DATE.test(value)) throw validationError(`${field} must be YYYY-MM-DD`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw validationError(`${field} is not a valid calendar date`);
  }
  return value;
}

export function assertDayOffRange(startsOn: string, endsOn: string): void {
  assertHolidayDate(startsOn, "starts_on");
  assertHolidayDate(endsOn, "ends_on");
  if (endsOn < startsOn) throw validationError("ends_on must be on or after starts_on");
}

export async function listSchoolHolidays(
  tx: Tx,
  input: { tenantId: string; from?: string; to?: string },
): Promise<{ country_code: string; public_holidays: PublicHoliday[]; school_days_off: SchoolDayOff[] }> {
  if (input.from) assertHolidayDate(input.from, "from");
  if (input.to) assertHolidayDate(input.to, "to");
  if (input.from && input.to && input.to < input.from) {
    throw validationError("to must be on or after from");
  }

  const profileRes = await tx.query<{ country: string | null }>(
    `SELECT country FROM school_profiles WHERE tenant_id = $1 LIMIT 1`,
    [input.tenantId],
  );
  const rawCountry = (profileRes.rows[0]?.country ?? "KE").trim().toUpperCase();
  const countryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : "KE";

  const pubParams: unknown[] = [countryCode];
  const pubWhere = ["country_code = $1"];
  if (input.from) {
    pubParams.push(input.from);
    pubWhere.push(`holiday_date >= $${pubParams.length}::date`);
  }
  if (input.to) {
    pubParams.push(input.to);
    pubWhere.push(`holiday_date <= $${pubParams.length}::date`);
  }
  const pubRes = await tx.query<{
    id: string; country_code: string; holiday_date: string; name: string; created_at: Date;
  }>(
    `SELECT id, country_code, holiday_date::text AS holiday_date, name, created_at
       FROM public_holidays
      WHERE ${pubWhere.join(" AND ")}
      ORDER BY holiday_date, id`,
    pubParams,
  );

  const offParams: unknown[] = [input.tenantId];
  const offWhere = ["tenant_id = $1", "archived_at IS NULL"];
  if (input.from) {
    offParams.push(input.from);
    offWhere.push(`ends_on >= $${offParams.length}::date`);
  }
  if (input.to) {
    offParams.push(input.to);
    offWhere.push(`starts_on <= $${offParams.length}::date`);
  }
  const offRes = await tx.query<{
    id: string; tenant_id: string; starts_on: string; ends_on: string; name: string; kind: DayOffKind; created_at: Date; archived_at: Date | null;
  }>(
    `SELECT id, tenant_id, starts_on::text AS starts_on, ends_on::text AS ends_on, name, kind, created_at, archived_at
       FROM school_days_off
      WHERE ${offWhere.join(" AND ")}
      ORDER BY starts_on, ends_on, id`,
    offParams,
  );

  return {
    country_code: countryCode,
    public_holidays: pubRes.rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    school_days_off: offRes.rows.map((r) => ({
      ...r,
      created_at: r.created_at.toISOString(),
      archived_at: r.archived_at ? r.archived_at.toISOString() : null,
    })),
  };
}

export async function createSchoolDayOff(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    starts_on: string;
    ends_on: string;
    name: string;
    kind: DayOffKind;
    ip: string | null;
  },
): Promise<SchoolDayOff> {
  assertDayOffRange(input.starts_on, input.ends_on);
  const name = input.name.trim();
  if (!name || name.length > 120) throw validationError("name must be 1 to 120 characters");

  const res = await tx.query<{
    id: string; tenant_id: string; starts_on: string; ends_on: string; name: string; kind: DayOffKind; created_at: Date; archived_at: Date | null;
  }>(
    `INSERT INTO school_days_off (tenant_id, starts_on, ends_on, name, kind, created_by)
     VALUES ($1, $2::date, $3::date, $4, $5, $6)
     RETURNING id, tenant_id, starts_on::text AS starts_on, ends_on::text AS ends_on, name, kind, created_at, archived_at`,
    [input.tenantId, input.starts_on, input.ends_on, name, input.kind, input.actorUserId],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.school_day_off.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { dayOffId: row.id, startsOn: row.starts_on, endsOn: row.ends_on, kind: row.kind },
    ip: input.ip,
  });
  return {
    ...row,
    created_at: row.created_at.toISOString(),
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
  };
}

export async function archiveSchoolDayOff(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; dayOffId: string; ip: string | null },
): Promise<SchoolDayOff> {
  const existing = await tx.query<{
    id: string; tenant_id: string; starts_on: string; ends_on: string; name: string; kind: DayOffKind; created_at: Date; archived_at: Date | null;
  }>(
    `SELECT id, tenant_id, starts_on::text AS starts_on, ends_on::text AS ends_on, name, kind, created_at, archived_at
       FROM school_days_off
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE`,
    [input.tenantId, input.dayOffId],
  );
  const row = existing.rows[0];
  if (!row) throw notFound("School day off not found");
  if (row.archived_at) {
    return { ...row, created_at: row.created_at.toISOString(), archived_at: row.archived_at.toISOString() };
  }
  const upd = await tx.query<{ archived_at: Date }>(
    `UPDATE school_days_off SET archived_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING archived_at`,
    [input.tenantId, input.dayOffId],
  );
  const archivedAt = upd.rows[0]!.archived_at;
  await recordSecurityEvent(tx, {
    eventType: "academics.school_day_off.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { dayOffId: row.id },
    ip: input.ip,
  });
  return {
    ...row,
    created_at: row.created_at.toISOString(),
    archived_at: archivedAt.toISOString(),
  };
}

export async function listPlatformPublicHolidays(
  db: IdentityDb,
  input: { countryCode?: string; year?: number },
): Promise<PublicHoliday[]> {
  const country = (input.countryCode ?? "KE").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw validationError("country_code must be a 2-letter ISO code");
  const params: unknown[] = [country];
  const where = ["country_code = $1"];
  if (input.year !== undefined) {
    params.push(`${input.year}-01-01`, `${input.year}-12-31`);
    where.push(`holiday_date BETWEEN $${params.length - 1}::date AND $${params.length}::date`);
  }
  const res = await db.query<{
    id: string; country_code: string; holiday_date: string; name: string; created_at: Date;
  }>(
    `SELECT id, country_code, holiday_date::text AS holiday_date, name, created_at
       FROM public_holidays
      WHERE ${where.join(" AND ")}
      ORDER BY holiday_date, id`,
    params,
  );
  return res.rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() }));
}
