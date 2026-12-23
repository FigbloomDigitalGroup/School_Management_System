import { randomUUID } from "node:crypto";
import type { AppPool } from "../../db/pool.js";
import type { Tx } from "../../db/sql.js";
import { withSystemTenantTransaction } from "../../db/systemTenantTransaction.js";
import { logWarn } from "../../log.js";
import { getSmsProvider, type SmsProvider, type SmsProviderMessage, type SmsProviderResult } from "./celcom.js";
import { maskPhone, normaliseKenyaPhone } from "./phone.js";
import { prepareSmsBody } from "./text.js";

/**
 * Text messages to guardians (docs/SMS.md, "Code"). Three steps, so that no database transaction is ever open while Celcom is called:
 *   1. reserveSms     (inside a tenant transaction, under a per-school advisory lock): works out this month's usage, inserts a `queued`
 *                     row for every text that fits under the school's monthly limit and a final row (`refused_limit`, `not_configured`,
 *                     `invalid_number`) for the rest. A school can never go over its limit, even with two senders at once.
 *   2. deliverQueuedSms (no transaction): Celcom, in chunks of 100.
 *   3. recordSmsResults (a second tenant transaction): `queued` becomes `sent` or `failed`.
 * `sendSms` does all three. A route passes `smsRunnerForRoute(pool, tenantId, userId)`; a worker job passes `ctx.fenced`.
 */
export type SmsPurpose = "announcement" | "invoice" | "invitation" | "payment";
export type TenantRunner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

export interface SmsItem {
  purpose: SmsPurpose;
  /** As stored on the guardian (any Kenyan format). Null or unreadable: recorded as `invalid_number`, never sent. */
  phone: string | null;
  /** The message. "<School name>: " is put in front unless `prefixSchool` is false (the caller already did). */
  text: string;
  /**
   * What is written to the log instead of `text` (same prefix rule). A sign-in invitation passes its text with the link replaced by
   * `[link]`: the real body, which holds a one-time token, is sent but never stored.
   */
  logBody?: string;
  prefixSchool?: boolean;
  guardianId?: string | null;
  /** The announcement / invoice / invitation / payment the text is about. */
  sourceId?: string | null;
  /** At most one text per key in a school (a re-run job, a double click). A conflicting item gets outcome `duplicate` and no row. */
  dedupeKey?: string | null;
}

export interface SmsOptions {
  /** The user the text is sent for (null for a job). */
  createdBy?: string | null;
  /** Tests pass a fake; otherwise the configured Celcom provider. */
  provider?: SmsProvider;
}

export type SmsOutcomeStatus = "sent" | "failed" | "refused_limit" | "not_configured" | "invalid_number" | "duplicate";

export interface SmsItemOutcome {
  /** Position in the `items` array that was passed in. */
  index: number;
  status: SmsOutcomeStatus;
  /** The sms_messages row (null for `duplicate`). */
  messageId: string | null;
  segments: number;
  errorCode: string | null;
  providerMessageId: string | null;
}

export interface SmsSendResult {
  outcomes: SmsItemOutcome[];
  counts: Record<SmsOutcomeStatus, number>;
  /** Segments of the texts Celcom accepted. */
  segmentsSent: number;
}

interface ReservedItem {
  index: number;
  status: "queued" | "refused_limit" | "not_configured" | "invalid_number" | "duplicate";
  rowId: string | null;
  segments: number;
  to: string | null;
  /** The real body to deliver (never stored when `logBody` was given). */
  message: string;
}

export interface SmsReservation {
  items: ReservedItem[];
}

export interface SmsDeliveryResult extends SmsProviderResult {
  rowId: string;
}

const MONTH_START_SQL = "(date_trunc('month', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi')";
const INSERT_CHUNK = 500;

/** The runner a route uses: its own short tenant transaction, no user session needed. */
export function smsRunnerForRoute(pool: AppPool, tenantId: string, userId: string | null): TenantRunner {
  return (fn) => withSystemTenantTransaction(pool, { tenantId, userId }, fn);
}

async function usageThisMonth(tx: Tx, tenantId: string): Promise<number> {
  const r = await tx.query<{ used: number }>(
    `SELECT COALESCE(sum(segments), 0)::int AS used FROM sms_messages
      WHERE tenant_id = $1 AND status IN ('queued', 'sent') AND created_at >= ${MONTH_START_SQL}`,
    [tenantId],
  );
  return r.rows[0]?.used ?? 0;
}

/** The monthly default (also what the database column defaults to): a school with no settings row is treated as having this many. */
export const DEFAULT_SMS_MONTHLY_LIMIT = 1000;

async function monthlyLimit(tx: Tx, tenantId: string): Promise<number> {
  const r = await tx.query<{ monthly_limit: number }>(`SELECT monthly_limit FROM sms_settings WHERE tenant_id = $1`, [tenantId]);
  return r.rows[0]?.monthly_limit ?? DEFAULT_SMS_MONTHLY_LIMIT;
}

/** Step 1. Run it inside a tenant transaction (`ctx.fenced` / `ctx.inTenant` in a job, `smsRunnerForRoute` in a route). */
export async function reserveSms(tx: Tx, items: SmsItem[], opts: SmsOptions = {}): Promise<SmsReservation> {
  const provider = opts.provider ?? getSmsProvider();
  const tenantId = tx.tenantId;
  // One writer at a time per school: usage is read, and the rows that fit are inserted, before the next writer reads it.
  // (No FOR UPDATE: the runtime roles hold no such privilege on sms_settings.)
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('sms:' || $1::text))`, [tenantId]);

  const name = (await tx.query<{ name: string | null }>(`SELECT public.sms_tenant_display_name() AS name`)).rows[0]?.name?.trim() ?? "";
  const limit = await monthlyLimit(tx, tenantId);
  let used = await usageThisMonth(tx, tenantId);

  const keys = [...new Set(items.map((i) => i.dedupeKey).filter((k): k is string => typeof k === "string" && k !== ""))];
  const existing = new Set<string>();
  if (keys.length > 0) {
    const r = await tx.query<{ dedupe_key: string }>(
      `SELECT dedupe_key FROM sms_messages WHERE tenant_id = $1 AND dedupe_key = ANY($2::text[])`,
      [tenantId, keys],
    );
    for (const row of r.rows) existing.add(row.dedupe_key);
  }

  interface Row {
    id: string;
    purpose: SmsPurpose;
    sourceId: string | null;
    guardianId: string | null;
    phone: string;
    body: string;
    segments: number;
    status: ReservedItem["status"];
    errorCode: string | null;
    dedupeKey: string | null;
  }
  const rows: Row[] = [];
  const reserved: ReservedItem[] = [];
  const seenKeys = new Set<string>();

  items.forEach((item, index) => {
    const prefix = item.prefixSchool === false || name === "" ? "" : `${name}: `;
    const real = prepareSmsBody(`${prefix}${item.text}`);
    if (real.body === "") throw new Error("sms_empty_body");
    const logged = item.logBody === undefined ? real.body : prepareSmsBody(`${prefix}${item.logBody}`).body || real.body;
    const key = item.dedupeKey && item.dedupeKey !== "" ? item.dedupeKey : null;
    if (key && (existing.has(key) || seenKeys.has(key))) {
      reserved.push({ index, status: "duplicate", rowId: null, segments: real.segments, to: null, message: real.body });
      return;
    }
    if (key) seenKeys.add(key);

    const to = normaliseKenyaPhone(item.phone);
    let status: ReservedItem["status"];
    let errorCode: string | null = null;
    if (to === null) {
      status = "invalid_number";
      errorCode = "invalid_number";
    } else if (!provider.configured) {
      status = "not_configured";
      errorCode = "not_configured";
    } else if (used + real.segments <= limit) {
      status = "queued";
      used += real.segments;
    } else {
      status = "refused_limit";
      errorCode = "monthly_limit";
    }
    const id = randomUUID();
    const rawPhone = (item.phone ?? "").trim().slice(0, 32);
    rows.push({
      id,
      purpose: item.purpose,
      sourceId: item.sourceId ?? null,
      guardianId: item.guardianId ?? null,
      phone: to ?? (rawPhone === "" ? "-" : rawPhone),
      body: logged,
      segments: real.segments,
      status,
      errorCode,
      dedupeKey: key,
    });
    reserved.push({ index, status, rowId: id, segments: real.segments, to, message: real.body });
  });

  const inserted = new Set<string>();
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const part = rows.slice(i, i + INSERT_CHUNK);
    const r = await tx.query<{ id: string }>(
      `INSERT INTO sms_messages (id, tenant_id, purpose, source_id, guardian_id, phone, body, segments, status, error_code, dedupe_key, created_by)
       SELECT r.id, $1::uuid, r.purpose, r.source_id, r.guardian_id, r.phone, r.body, r.segments, r.status, r.error_code, r.dedupe_key, $2::uuid
         FROM unnest($3::uuid[], $4::text[], $5::uuid[], $6::uuid[], $7::text[], $8::text[], $9::smallint[], $10::text[], $11::text[], $12::text[])
              AS r(id, purpose, source_id, guardian_id, phone, body, segments, status, error_code, dedupe_key)
       ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        tenantId,
        opts.createdBy ?? null,
        part.map((p) => p.id),
        part.map((p) => p.purpose),
        part.map((p) => p.sourceId),
        part.map((p) => p.guardianId),
        part.map((p) => p.phone),
        part.map((p) => p.body),
        part.map((p) => p.segments),
        part.map((p) => p.status),
        part.map((p) => p.errorCode),
        part.map((p) => p.dedupeKey),
      ],
    );
    for (const row of r.rows) inserted.add(row.id);
  }
  // A row that lost a dedupe race anyway (it cannot, under the lock) is reported as a duplicate, never delivered.
  for (const item of reserved) {
    if (item.rowId && !inserted.has(item.rowId)) {
      item.status = "duplicate";
      item.rowId = null;
      item.to = null;
    }
  }
  return { items: reserved };
}

/** Step 2. No transaction may be open. Never throws; one result per `queued` item. */
export async function deliverQueuedSms(reservation: SmsReservation, provider: SmsProvider = getSmsProvider()): Promise<SmsDeliveryResult[]> {
  const queued = reservation.items.filter((i) => i.status === "queued" && i.rowId && i.to);
  if (queued.length === 0) return [];
  const messages: SmsProviderMessage[] = queued.map((i) => ({ clientId: i.rowId!, to: i.to!, message: i.message }));
  let results: SmsProviderResult[];
  try {
    results = messages.length === 1 ? [await provider.send(messages[0]!)] : await provider.sendBulk(messages);
  } catch {
    results = messages.map((m) => ({ clientId: m.clientId, ok: false, providerMessageId: null, errorCode: "network_error", retryable: true }));
  }
  const byClient = new Map(results.map((r) => [r.clientId, r]));
  const out = messages.map((m, i): SmsDeliveryResult => {
    const r = byClient.get(m.clientId) ?? results[i];
    return { rowId: m.clientId, clientId: m.clientId, ok: r?.ok === true, providerMessageId: r?.ok ? (r.providerMessageId ?? null) : null, errorCode: r?.ok ? null : (r?.errorCode ?? "no_response"), retryable: r?.retryable ?? false };
  });
  const lowCredit = out.filter((r) => r.errorCode === "low_credit").length;
  if (lowCredit > 0) logWarn("sms_provider_low_credit", { error_code: "low_credit", outcome: String(lowCredit) });
  const config = out.filter((r) => r.errorCode === "configuration").length;
  if (config > 0) logWarn("sms_provider_configuration_error", { error_code: "configuration", outcome: String(config) });
  return out;
}

/** Step 3. Inside a tenant transaction. A row only moves from `queued` (the database refuses any other change). */
export async function recordSmsResults(tx: Tx, results: SmsDeliveryResult[]): Promise<void> {
  if (results.length === 0) return;
  await tx.query(
    `UPDATE sms_messages m
        SET status = r.status, provider_message_id = r.pid, error_code = r.err,
            sent_at = CASE WHEN r.status = 'sent' THEN now() ELSE NULL END
       FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[]) AS r(id, status, pid, err)
      WHERE m.tenant_id = $1 AND m.id = r.id AND m.status = 'queued'`,
    [
      tx.tenantId,
      results.map((r) => r.rowId),
      results.map((r) => (r.ok ? "sent" : "failed")),
      results.map((r) => r.providerMessageId),
      results.map((r) => r.errorCode),
    ],
  );
}

function summarise(reservation: SmsReservation, results: SmsDeliveryResult[]): SmsSendResult {
  const byRow = new Map(results.map((r) => [r.rowId, r]));
  const counts: Record<SmsOutcomeStatus, number> = { sent: 0, failed: 0, refused_limit: 0, not_configured: 0, invalid_number: 0, duplicate: 0 };
  let segmentsSent = 0;
  const outcomes = reservation.items.map((i): SmsItemOutcome => {
    let status: SmsOutcomeStatus;
    let errorCode: string | null = null;
    let providerMessageId: string | null = null;
    if (i.status === "queued") {
      const r = i.rowId ? byRow.get(i.rowId) : undefined;
      status = r?.ok ? "sent" : "failed";
      errorCode = r?.ok ? null : (r?.errorCode ?? "no_response");
      providerMessageId = r?.ok ? r.providerMessageId : null;
      if (status === "sent") segmentsSent += i.segments;
    } else {
      status = i.status;
      errorCode = i.status === "duplicate" ? null : i.status === "refused_limit" ? "monthly_limit" : i.status;
    }
    counts[status] += 1;
    return { index: i.index, status, messageId: i.rowId, segments: i.segments, errorCode, providerMessageId };
  });
  return { outcomes, counts, segmentsSent };
}

/**
 * Reserve, deliver, record. `run` opens one tenant transaction per call (it is called twice, never while Celcom is being called).
 * The result says what happened to each item, in order.
 */
export async function sendSms(run: TenantRunner, items: SmsItem[], opts: SmsOptions = {}): Promise<SmsSendResult> {
  const provider = opts.provider ?? getSmsProvider();
  const reservation = await run((tx) => reserveSms(tx, items, { ...opts, provider }));
  const results = await deliverQueuedSms(reservation, provider);
  if (results.length > 0) {
    try {
      await run((tx) => recordSmsResults(tx, results));
    } catch {
      // The texts went out. The rows stay `queued` (they still count against the limit, which is the safe side); say what happened.
      logWarn("sms_record_failed", { error_code: "record_failed", outcome: String(results.length) });
    }
  }
  return summarise(reservation, results);
}

export interface SmsStatus {
  configured: boolean;
  monthly_limit: number;
  used_this_month: number;
  remaining: number;
}

export async function smsStatus(tx: Tx, tenantId: string, provider: SmsProvider = getSmsProvider()): Promise<SmsStatus> {
  const limit = await monthlyLimit(tx, tenantId);
  const used = await usageThisMonth(tx, tenantId);
  return { configured: provider.configured, monthly_limit: limit, used_this_month: used, remaining: Math.max(0, limit - used) };
}

export interface SmsMessageRow {
  id: string;
  purpose: SmsPurpose;
  source_id: string | null;
  guardian_id: string | null;
  phone: string;
  body: string;
  segments: number;
  status: string;
  error_code: string | null;
  created_at: string;
  sent_at: string | null;
  sort_created: string;
}

/** The log, newest first, keyset-paged by (created_at, id). Phone numbers come back masked except the last 3 digits. */
export async function listSmsMessages(
  tx: Tx,
  input: { tenantId: string; limit: number; cursorKeys: string[] | null; purpose: SmsPurpose | null },
): Promise<SmsMessageRow[]> {
  const params: unknown[] = [input.tenantId];
  const where = ["tenant_id = $1"];
  if (input.purpose) {
    params.push(input.purpose);
    where.push(`purpose = $${params.length}`);
  }
  if (input.cursorKeys?.length === 2) {
    params.push(input.cursorKeys[0], input.cursorKeys[1]);
    where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(input.limit + 1);
  const r = await tx.query<Omit<SmsMessageRow, "phone"> & { phone: string }>(
    `SELECT id, purpose, source_id, guardian_id, phone, body, segments, status, error_code,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
            to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_created
       FROM sms_messages
      WHERE ${where.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  return r.rows.map((row) => ({ ...row, phone: maskPhone(row.phone) }));
}
