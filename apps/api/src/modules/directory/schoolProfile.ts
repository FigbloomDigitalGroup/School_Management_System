import type { Tx } from "../../db/sql.js";
import { notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import {
  ACCENT_PATTERN,
  CONTACT_EMAIL_MAX_LENGTH,
  CONTACT_EMAIL_PATTERN,
  CONTACT_PHONE_PATTERN,
} from "./contact.js";

export type InstitutionType = "k12" | "higher_ed";

/**
 * How the school asks to be paid (docs/SCHOOL-PAYMENT-DETAILS.md, migration 142). Paybill and till are the M-Pesa numbers (5 to 7 digits);
 * bank details and notes are free text of 1 to 500 characters once trimmed. Each is `null` until a school administrator sets it. The number,
 * length and trim rules are also CHECK constraints on `school_profiles`, so a value that skips this module is still refused by the database.
 */
export const PAYMENT_NUMBER_PATTERN = "^[0-9]{5,7}$";
export const PAYMENT_TEXT_MAX_LENGTH = 500;
/** True for any control character but tab, line feed and carriage return (a bank's details may run over a few lines), and for delete. */
export function hasForbiddenPaymentTextCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue;
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}
/**
 * The account number that goes with the paybill (migration 181): 1 to 40 characters once trimmed, no control character at all (a line break or a
 * tab makes no sense in an account number), and only beside a paybill. Free text, not digits only: a paybill's account is often letters and digits.
 */
export const PAYMENT_ACCOUNT_MAX_LENGTH = 40;
export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}
export const PAYMENT_FIELDS = ["payment_paybill", "payment_paybill_account", "payment_till", "payment_bank_details", "payment_notes"] as const;
export type PaymentField = (typeof PAYMENT_FIELDS)[number];

export interface PublicSchoolProfile {
  tenantId: string;
  name: string;
  slug: string;
  status: string;
  timezone: string;
  organizationId: string;
  county: string | null;
  country: string | null;
  level: string | null;
  institution_type: InstitutionType | null;
  contact_email: string | null;
  contact_phone: string | null;
  moe_registration: string | null;
  // P3-AUDIT-005: no logo storage key is accepted from, or returned to, a client. A server-assigned
  // key will be introduced with the storage integration (same contract as directory documents).
  accent: string | null;
  payment_paybill: string | null;
  payment_paybill_account: string | null;
  payment_till: string | null;
  payment_bank_details: string | null;
  payment_notes: string | null;
  updated_at: string | null;
}

export interface PatchSchoolProfileInput {
  tenantId: string;
  actorUserId: string;
  name?: string;
  timezone?: string;
  county?: string | null;
  country?: string | null;
  level?: string | null;
  institution_type?: InstitutionType | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  moe_registration?: string | null;
  accent?: string | null;
  payment_paybill?: string | null;
  payment_paybill_account?: string | null;
  payment_till?: string | null;
  payment_bank_details?: string | null;
  payment_notes?: string | null;
  ip?: string | null;
}

function isKnownTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function isoStamp(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return typeof value === "string" ? value : value.toISOString();
}

/**
 * School-profile contact and presentation validation (P3-AUDIT-013).
 *
 * These fields were length-checked only. `contact_email` / `contact_phone` now follow the same
 * directory-wide rules as guardian and staff contacts, and `accent` — which existing clients
 * interpolate into CSS — is restricted to a token shape that cannot terminate or extend a
 * declaration. See `./contact.ts` for why `accent` is a conservative token rather than a
 * hex-colour assertion.
 */
function validateProfileFields(input: {
  contact_email: string | null;
  contact_phone: string | null;
  accent: string | null;
}): void {
  if (input.contact_phone != null && !new RegExp(CONTACT_PHONE_PATTERN).test(input.contact_phone)) {
    throw validationError("contact_phone is invalid");
  }
  if (input.contact_email != null) {
    if (
      input.contact_email.length > CONTACT_EMAIL_MAX_LENGTH ||
      !new RegExp(CONTACT_EMAIL_PATTERN, "i").test(input.contact_email)
    ) {
      throw validationError("contact_email is invalid");
    }
  }
  if (input.accent != null && !new RegExp(ACCENT_PATTERN).test(input.accent)) {
    throw validationError(
      "accent must be a short token such as #1d4ed8 or brand-primary (letters, digits, - and _ only)",
    );
  }
}

/**
 * The payment details of the resulting record (docs/SCHOOL-PAYMENT-DETAILS.md). The route has already trimmed and checked what a client
 * sent; this checks the record that will be stored, so a stray value cannot be carried forward by a PATCH that touches something else.
 */
function validatePaymentFields(next: Record<PaymentField, string | null>): void {
  for (const field of ["payment_paybill", "payment_till"] as const) {
    const v = next[field];
    if (v != null && !new RegExp(PAYMENT_NUMBER_PATTERN).test(v)) throw validationError(`${field} must be 5 to 7 digits`);
  }
  const account = next.payment_paybill_account;
  if (account != null) {
    if (account.length < 1 || account.length > PAYMENT_ACCOUNT_MAX_LENGTH || account !== account.trim() || hasControlCharacter(account)) {
      throw validationError(`payment_paybill_account must be 1 to ${PAYMENT_ACCOUNT_MAX_LENGTH} characters of text, with no leading or trailing space`);
    }
    if (next.payment_paybill == null) throw validationError("payment_paybill_account needs a payment_paybill");
  }
  for (const field of ["payment_bank_details", "payment_notes"] as const) {
    const v = next[field];
    if (v == null) continue;
    if (v.length < 1 || v.length > PAYMENT_TEXT_MAX_LENGTH || v !== v.trim() || hasForbiddenPaymentTextCharacter(v)) {
      throw validationError(`${field} must be 1 to ${PAYMENT_TEXT_MAX_LENGTH} characters of text, with no leading or trailing space`);
    }
  }
}

export async function getSchoolProfile(
  db: Tx,
  input: { tenantId: string },
): Promise<PublicSchoolProfile> {
  const result = await db.query<{
    id: string;
    name: string;
    slug: string;
    status: string;
    timezone: string;
    organization_id: string;
    county: string | null;
    country: string | null;
    level: string | null;
    institution_type: string | null;
    contact_email: string | null;
    contact_phone: string | null;
    moe_registration: string | null;
    accent: string | null;
    payment_paybill: string | null;
    payment_paybill_account: string | null;
    payment_till: string | null;
    payment_bank_details: string | null;
    payment_notes: string | null;
    updated_at: Date | string | null;
  }>(
    `SELECT t.id, t.name, t.slug, t.status, t.timezone, t.organization_id,
            p.county, p.country, p.level, p.institution_type,
            p.contact_email, p.contact_phone, p.moe_registration,
            p.accent, p.payment_paybill, p.payment_paybill_account, p.payment_till, p.payment_bank_details, p.payment_notes, p.updated_at
       FROM tenants t
       LEFT JOIN school_profiles p ON p.tenant_id = t.id
      WHERE t.id = $1`,
    [input.tenantId],
  );
  const row = result.rows[0];
  if (!row) throw notFound("School not found");
  return {
    tenantId: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    timezone: row.timezone,
    organizationId: row.organization_id,
    county: row.county,
    country: row.country,
    level: row.level,
    institution_type: (row.institution_type as InstitutionType | null) ?? null,
    contact_email: row.contact_email,
    contact_phone: row.contact_phone,
    moe_registration: row.moe_registration,
    accent: row.accent,
    payment_paybill: row.payment_paybill,
    payment_paybill_account: row.payment_paybill_account,
    payment_till: row.payment_till,
    payment_bank_details: row.payment_bank_details,
    payment_notes: row.payment_notes,
    updated_at: isoStamp(row.updated_at),
  };
}

/**
 * Row provenance for `school_profiles` — why there is no create route.
 *
 * `school_profiles.tenant_id` is the primary key AND a foreign key to `tenants`, so a profile row
 * is a 1:1 extension of a school, not an independently creatable object:
 *
 *   * it cannot exist without a tenant (FK), and there can never be two for one school (PK);
 *   * tenant provisioning is Stage 7's, not the directory's, so the directory never decides that
 *     a school exists;
 *   * RLS (`school_profiles_tenant`, migration 016) scopes every read and write to
 *     `app_current_tenant_id()`, so the row is owned by construction, not by a supplied id.
 *
 * The row is therefore created on demand the first time anyone writes profile fields, by this
 * function. A separate `POST .../school-profile` would add a second way to produce the same row
 * and a 409 path that cannot be reached meaningfully — so one is deliberately not published.
 * (Stage 8 open question from the reconciliation: resolved, not deferred.)
 *
 * The row is materialised *before* the read below so the subsequent `FOR UPDATE` always has
 * something to lock, which is what makes concurrent PATCHes serialise (P3-AUDIT-012) instead of
 * each reading the same `current` and overwriting the other's fields.
 */
async function ensureProfileRowLocked(db: Tx, tenantId: string): Promise<void> {
  try {
    await db.query(
      `INSERT INTO school_profiles (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`,
      [tenantId],
    );
  } catch (err) {
    // Authorization already proved a membership in this school, so the tenant exists on every
    // real path. Kept so a deleted-mid-request school is a 404 and not a 500.
    if ((err as { code?: string } | null)?.code === "23503") throw notFound("School not found");
    throw err;
  }
  await db.query(`SELECT 1 FROM school_profiles WHERE tenant_id = $1 FOR UPDATE`, [tenantId]);
}

export async function patchSchoolProfile(
  db: Tx,
  input: PatchSchoolProfileInput,
): Promise<PublicSchoolProfile> {
  await ensureProfileRowLocked(db, input.tenantId);
  const current = await getSchoolProfile(db, { tenantId: input.tenantId });

  const nextName = input.name !== undefined ? input.name.trim() : current.name;
  const nextTimezone = input.timezone !== undefined ? input.timezone.trim() : current.timezone;
  if (!nextName || nextName.length > 200) throw validationError("name must be 1–200 characters");
  if (!nextTimezone || nextTimezone.length > 64) throw validationError("timezone must be 1–64 characters");
  // P3-AUDIT-004 (TS/SQL twin of migration 023): reject an unknown zone early with a clear message.
  // The database remains the authority (pg_timezone_names) and re-checks inside the identity function.
  if (input.timezone !== undefined && !isKnownTimezone(nextTimezone)) {
    throw validationError("timezone must be a recognised time zone name, e.g. Africa/Nairobi");
  }

  if (input.name !== undefined || input.timezone !== undefined) {
    try {
      await db.query(`SELECT * FROM directory_update_tenant_identity($1, $2)`, [
        nextName,
        nextTimezone,
      ]);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "42501") throw validationError("tenant context required");
      if (code === "22023") throw validationError("invalid name or timezone");
      if (code === "P0002") throw notFound("School not found");
      throw err;
    }
  }

  const county = input.county !== undefined ? input.county : current.county;
  const country = input.country !== undefined ? input.country : current.country;
  const level = input.level !== undefined ? input.level : current.level;
  const institution_type =
    input.institution_type !== undefined ? input.institution_type : current.institution_type;
  const contact_email =
    input.contact_email !== undefined ? input.contact_email : current.contact_email;
  const contact_phone =
    input.contact_phone !== undefined ? input.contact_phone : current.contact_phone;
  const moe_registration =
    input.moe_registration !== undefined ? input.moe_registration : current.moe_registration;
  const accent = input.accent !== undefined ? input.accent : current.accent;
  const paybill = input.payment_paybill !== undefined ? input.payment_paybill : current.payment_paybill;
  // The account number belongs to the paybill it was saved with, so a request that changes or clears the paybill and does not name the account takes
  // the old one away (a client that does not know the field, such as an older web build, cannot clear it itself, and must never leave a parent paying
  // a new paybill with the old one's account). A request that names the account is checked as sent, below.
  const paybillAccount =
    input.payment_paybill_account !== undefined
      ? input.payment_paybill_account
      : paybill !== current.payment_paybill
        ? null
        : current.payment_paybill_account;
  const payment: Record<PaymentField, string | null> = {
    payment_paybill: paybill,
    payment_paybill_account: paybillAccount,
    payment_till: input.payment_till !== undefined ? input.payment_till : current.payment_till,
    payment_bank_details: input.payment_bank_details !== undefined ? input.payment_bank_details : current.payment_bank_details,
    payment_notes: input.payment_notes !== undefined ? input.payment_notes : current.payment_notes,
  };

  // Validate the resulting record, not just the submitted fields, so a value that predates this
  // rule cannot be silently carried forward by a PATCH that touches something else.
  validateProfileFields({ contact_email, contact_phone, accent });
  validatePaymentFields(payment);

  // logo_object_key is intentionally not written here (P3-AUDIT-005).
  // The row is guaranteed to exist and be locked by ensureProfileRowLocked; the ON CONFLICT arm
  // is kept as a belt-and-braces no-op path rather than relied upon for creation.
  await db.query(
    `INSERT INTO school_profiles (
       tenant_id, county, country, level, institution_type,
       contact_email, contact_phone, moe_registration, accent,
       payment_paybill, payment_paybill_account, payment_till, payment_bank_details, payment_notes, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now())
     ON CONFLICT (tenant_id) DO UPDATE SET
       county = EXCLUDED.county,
       country = EXCLUDED.country,
       level = EXCLUDED.level,
       institution_type = EXCLUDED.institution_type,
       contact_email = EXCLUDED.contact_email,
       contact_phone = EXCLUDED.contact_phone,
       moe_registration = EXCLUDED.moe_registration,
       accent = EXCLUDED.accent,
       payment_paybill = EXCLUDED.payment_paybill,
       payment_paybill_account = EXCLUDED.payment_paybill_account,
       payment_till = EXCLUDED.payment_till,
       payment_bank_details = EXCLUDED.payment_bank_details,
       payment_notes = EXCLUDED.payment_notes,
       updated_at = now()`,
    [
      input.tenantId,
      county,
      country,
      level,
      institution_type,
      contact_email,
      contact_phone,
      moe_registration,
      accent,
      payment.payment_paybill,
      payment.payment_paybill_account,
      payment.payment_till,
      payment.payment_bank_details,
      payment.payment_notes,
    ],
  );

  await recordSecurityEvent(db, {
    eventType: "directory.school_profile.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      fields: Object.keys(input).filter((k) => !["tenantId", "actorUserId", "ip"].includes(k)),
    },
    ip: input.ip ?? null,
  });

  // A change to how the school asks to be paid is a financial event of its own (classified `financial`, migration 106's `^finance\.`). The
  // detail names the fields and never carries a number, a bank detail or a note, as `directory.school_profile.updated` above never does.
  const changedPayment = PAYMENT_FIELDS.filter((f) => payment[f] !== current[f]);
  if (changedPayment.length > 0) {
    await recordSecurityEvent(db, {
      eventType: "finance.payment_details.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { fields: changedPayment, cleared: changedPayment.filter((f) => payment[f] === null) },
      ip: input.ip ?? null,
    });
  }

  return getSchoolProfile(db, { tenantId: input.tenantId });
}
