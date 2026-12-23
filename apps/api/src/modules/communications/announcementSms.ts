import type { Tx } from "../../db/sql.js";
import { PermanentJobError, type JobContext } from "../../worker/runtime.js";
import { normaliseKenyaPhone, sendSms, type SmsItem, type SmsOutcomeStatus, type SmsProvider } from "../sms/index.js";

/**
 * Announcement texts (docs/SMS.md, slice S2). Publishing an announcement with the `sms` channel enqueues job `announcement.sms`; this is the
 * job. It texts the GUARDIANS the audience reaches, at the phone number on file (so a parent without the app is reached too): staff and
 * learners are never texted. One text per distinct phone, however many children the guardian has.
 *
 * Who is reached mirrors `communications_audience_reaches` (048, 110) and `family_my_children()` (099), counted for the whole school:
 * an active, not archived guardian with a live guardian_links row to an active, not archived learner, and
 *   - `whole_school`, a `role` / `roles` audience that includes `parent`: every such guardian;
 *   - `class`: the learner is on that active class's roll now;
 *   - `form_level`: the learner is on the roll of an active class of that form level in the CURRENT academic year (the year NUMBER only:
 *     Playgroup, PP1, Grade 1 and Form 1 are all year 1, exactly as for the in-app announcement);
 *   - anything else (`user`, `people`, a role without `parent`): nobody is texted.
 * The composer's "this reaches N phones" is the same rule in SQL (`communications_announcement_sms_reach`, migration 200).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Phones handed to the service per call. The lease is extended between calls. */
export const ANNOUNCEMENT_SMS_CHUNK = 500;

export type SmsAudienceScope =
  | { kind: "all" }
  | { kind: "class"; classId: string }
  | { kind: "form_level"; formLevel: number }
  | { kind: "none" };

export function smsScopeForAudience(audience: Record<string, unknown> | null | undefined): SmsAudienceScope {
  const a = audience ?? {};
  switch (a.kind) {
    case "whole_school":
      return { kind: "all" };
    case "role":
      return a.role === "parent" ? { kind: "all" } : { kind: "none" };
    case "roles":
      return Array.isArray(a.roles) && a.roles.includes("parent") ? { kind: "all" } : { kind: "none" };
    case "class":
      return typeof a.class_id === "string" && UUID.test(a.class_id) ? { kind: "class", classId: a.class_id } : { kind: "none" };
    case "form_level":
      return typeof a.form_level === "number" && Number.isInteger(a.form_level) && a.form_level >= 0
        ? { kind: "form_level", formLevel: a.form_level }
        : { kind: "none" };
    default:
      return { kind: "none" };
  }
}

export interface GuardianPhone {
  guardianId: string;
  phone: string;
}

/**
 * The guardians an audience reaches that have a phone number on file, one row each, in a stable order. Runs in a tenant transaction.
 *
 * Four single-table reads joined in memory, on purpose: under the worker's row-level-security policies the planner cannot flatten a
 * correlated EXISTS (or a big join) into a hash join when a table has no statistics yet, which is exactly the state of a school whose
 * guardians were just imported. It then runs the inner query once per guardian: a school of 1,000 guardians timed out at 30 s. Each of the
 * reads below is a plain scan of one school's rows (the classes join is against a handful of classes), so the cost is linear whatever the
 * planner knows.
 */
export async function loadAnnouncementGuardians(tx: Tx, tenantId: string, scope: SmsAudienceScope): Promise<GuardianPhone[]> {
  if (scope.kind === "none") return [];

  // learners who may be texted about: active and not archived (and, for a class or year group, on that roll)
  const learners = await tx.query<{ id: string }>(
    `SELECT id FROM learners WHERE tenant_id = $1 AND active IS TRUE AND archived_at IS NULL`,
    [tenantId],
  );
  let reachable = new Set(learners.rows.map((r) => r.id));
  if (scope.kind === "class") {
    const roll = await tx.query<{ learner_id: string }>(
      `SELECT cm.learner_id
         FROM class_memberships cm
         JOIN classes c ON c.tenant_id = $1 AND c.id = cm.class_id AND c.active = true AND c.archived_at IS NULL
        WHERE cm.tenant_id = $1 AND cm.class_id = $2 AND cm.active = true AND cm.archived_at IS NULL`,
      [tenantId, scope.classId],
    );
    const onRoll = new Set(roll.rows.map((r) => r.learner_id));
    reachable = new Set([...reachable].filter((id) => onRoll.has(id)));
  } else if (scope.kind === "form_level") {
    const roll = await tx.query<{ learner_id: string }>(
      `SELECT cm.learner_id
         FROM class_memberships cm
         JOIN classes c ON c.tenant_id = $1 AND c.id = cm.class_id AND c.form_level = $2 AND c.active = true AND c.archived_at IS NULL
         JOIN academic_years y ON y.tenant_id = $1 AND y.id = cm.academic_year_id AND y.is_current = true
        WHERE cm.tenant_id = $1 AND cm.active = true AND cm.archived_at IS NULL`,
      [tenantId, scope.formLevel],
    );
    const onRoll = new Set(roll.rows.map((r) => r.learner_id));
    reachable = new Set([...reachable].filter((id) => onRoll.has(id)));
  }
  if (reachable.size === 0) return [];

  const links = await tx.query<{ guardian_id: string; learner_id: string }>(
    `SELECT guardian_id, learner_id FROM guardian_links WHERE tenant_id = $1 AND archived_at IS NULL`,
    [tenantId],
  );
  const wanted = new Set<string>();
  for (const l of links.rows) if (reachable.has(l.learner_id)) wanted.add(l.guardian_id);
  if (wanted.size === 0) return [];

  const guardians = await tx.query<{ id: string; phone: string }>(
    `SELECT id, phone FROM guardians
      WHERE tenant_id = $1 AND active IS TRUE AND archived_at IS NULL AND phone IS NOT NULL AND btrim(phone) <> ''
      ORDER BY id`,
    [tenantId],
  );
  return guardians.rows.filter((g) => wanted.has(g.id)).map((g) => ({ guardianId: g.id, phone: g.phone }));
}

/** "Subject. Body". A subject that already ends in . ! or ? is not given a second full stop. The service adds the "<School>: " prefix. */
export function announcementSmsText(subject: string, body: string): string {
  const s = subject.trim();
  const b = body.trim();
  if (s === "") return b;
  if (b === "") return s;
  return /[.!?]$/.test(s) ? `${s} ${b}` : `${s}. ${b}`;
}

/**
 * One item per distinct normalised phone (the guardian with the lowest id keeps it). A number that cannot be texted still becomes an
 * item, so the service records it as `invalid_number` in the school's log; its key is the guardian's, not the number's.
 */
export function buildAnnouncementSmsItems(
  announcementId: string,
  text: string,
  guardians: GuardianPhone[],
): { items: SmsItem[]; phones: number } {
  const items: SmsItem[] = [];
  const seen = new Set<string>();
  let phones = 0;
  for (const g of guardians) {
    const normalised = normaliseKenyaPhone(g.phone);
    if (normalised === null) {
      items.push({ purpose: "announcement", phone: g.phone, text, guardianId: g.guardianId, sourceId: announcementId, dedupeKey: `announcement:${announcementId}:guardian:${g.guardianId}` });
      continue;
    }
    if (seen.has(normalised)) continue;
    seen.add(normalised);
    phones += 1;
    items.push({ purpose: "announcement", phone: normalised, text, guardianId: g.guardianId, sourceId: announcementId, dedupeKey: `announcement:${announcementId}:${normalised}` });
  }
  return { items, phones };
}

type Counts = Record<SmsOutcomeStatus, number>;
const emptyCounts = (): Counts => ({ sent: 0, failed: 0, refused_limit: 0, not_configured: 0, invalid_number: 0, duplicate: 0 });

/**
 * The delivery row's status (a CHECK allows only queued / skipped_no_provider / failed / sent). `sent` when at least one text went out (the counts
 * say how many did not), `skipped_no_provider` when SMS is not set up, `failed` when there was someone to text and nothing went out, and
 * `sent` with `reason: "no_phones"` when the audience has no phone to text at all (nothing failed).
 */
export function announcementSmsDeliveryStatus(c: Counts, phones: number): { status: "sent" | "failed" | "skipped_no_provider"; reason: string | null } {
  if (c.sent > 0) return { status: "sent", reason: null };
  if (c.not_configured > 0) return { status: "skipped_no_provider", reason: "sms_not_configured" };
  if (c.refused_limit > 0) return { status: "failed", reason: "monthly_limit" };
  if (c.failed > 0) return { status: "failed", reason: "provider_error" };
  if (phones === 0 && c.invalid_number === 0) return { status: "sent", reason: "no_phones" };
  if (c.invalid_number > 0) return { status: "failed", reason: "invalid_number" };
  return { status: "failed", reason: "unconfirmed" }; // texts were reserved but no result was ever recorded (a crash), so nothing can be claimed
}

export async function processAnnouncementSmsJob(ctx: JobContext, provider?: SmsProvider): Promise<void> {
  const announcementId = ctx.payload.announcementId;
  if (typeof announcementId !== "string" || !UUID.test(announcementId)) throw new PermanentJobError("invalid_payload");

  const loaded = await ctx.inTenant(async (tx) => {
    const ann = await tx.query<{ subject: string; body: string; audience: Record<string, unknown>; channels: string[]; published_at: Date | null }>(
      `SELECT subject, body, audience, channels, published_at FROM communications_announcements WHERE tenant_id = $1 AND id = $2`,
      [ctx.tenantId, announcementId],
    );
    const row = ann.rows[0];
    if (!row) throw new PermanentJobError("announcement_not_visible");
    if (!row.published_at) throw new PermanentJobError("announcement_not_published");
    if (!row.channels.includes("sms")) throw new PermanentJobError("sms_channel_absent");
    const prior = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications_announcement_deliveries WHERE tenant_id = $1 AND announcement_id = $2 AND channel = 'sms'`,
      [ctx.tenantId, announcementId],
    );
    if ((prior.rows[0]?.n ?? 0) > 0) return null; // finished before (a retry after the last step)
    const scope = smsScopeForAudience(row.audience);
    return { subject: row.subject, body: row.body, guardians: await loadAnnouncementGuardians(tx, ctx.tenantId, scope) };
  });
  if (!loaded) return;

  const text = announcementSmsText(loaded.subject, loaded.body);
  const { items, phones } = buildAnnouncementSmsItems(announcementId, text, loaded.guardians);

  let duplicates = 0;
  for (let i = 0; i < items.length; i += ANNOUNCEMENT_SMS_CHUNK) {
    // every chunk is reserved, delivered and recorded on its own: a crash loses at most the chunk in flight, and a retry sees the rest as duplicates
    const res = await sendSms(ctx.fenced, items.slice(i, i + ANNOUNCEMENT_SMS_CHUNK), {
      createdBy: ctx.enqueuedByUserId,
      ...(provider ? { provider } : {}),
    });
    duplicates += res.counts.duplicate;
    if (i + ANNOUNCEMENT_SMS_CHUNK < items.length) await ctx.extendLease();
  }

  await ctx.fenced(async (tx) => {
    const prior = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications_announcement_deliveries WHERE tenant_id = $1 AND announcement_id = $2 AND channel = 'sms'`,
      [ctx.tenantId, announcementId],
    );
    if ((prior.rows[0]?.n ?? 0) > 0) return;
    // The totals come from the school's own log, so a job that was retried after a crash still reports every text of this announcement.
    const logged = await tx.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM sms_messages
        WHERE tenant_id = $1 AND purpose = 'announcement' AND source_id = $2 GROUP BY status`,
      [ctx.tenantId, announcementId],
    );
    const counts = emptyCounts();
    for (const r of logged.rows) {
      // a text that crashed between reservation and delivery stays `queued` (it keeps counting against the month): it is not reported as sent
      if (r.status in counts) counts[r.status as SmsOutcomeStatus] += r.n;
    }
    counts.duplicate = duplicates;
    const verdict = announcementSmsDeliveryStatus(counts, phones);
    await tx.query(
      `INSERT INTO communications_announcement_deliveries (tenant_id, announcement_id, channel, status, detail)
       VALUES ($1, $2, 'sms', $3, $4::jsonb)`,
      [
        ctx.tenantId,
        announcementId,
        verdict.status,
        JSON.stringify({
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          sent: counts.sent,
          failed: counts.failed,
          refused_limit: counts.refused_limit,
          invalid_number: counts.invalid_number,
          not_configured: counts.not_configured,
          duplicate: counts.duplicate,
          phones,
        }),
      ],
    );
  });
}
