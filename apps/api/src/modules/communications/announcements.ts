import type { Tx } from "../../db/sql.js";
import { notFound, validationError } from "../../http/errors.js";
import type { PageInfo } from "../../http/pagination.js";
import { uuidString } from "../../http/schemas.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { SCHOOL_ROLES } from "../identity/roles.js";

export type AnnouncementChannel = "in_app" | "push" | "sms" | "email";

export interface AnnouncementRow {
  id: string;
  tenant_id: string;
  author_id: string;
  subject: string;
  body: string;
  audience: Record<string, unknown>;
  channels: AnnouncementChannel[];
  published_at: string | null;
  created_at: string;
}

export interface AnnouncementDeliveryRow {
  id: string;
  tenant_id: string;
  announcement_id: string;
  channel: "push" | "sms" | "email";
  status: "queued" | "skipped_no_provider" | "failed" | "sent";
  detail: Record<string, unknown>;
  created_at: string;
}

const COLS = `id, tenant_id, author_id, subject, body, audience, channels, published_at, created_at`;
const VALID_ROLES = new Set<string>(SCHOOL_ROLES);

function mapRow(r: AnnouncementRow & { page_key?: string }): AnnouncementRow {
  const { page_key: _pageKey, ...rest } = r;
  return {
    ...rest,
    channels: rest.channels as AnnouncementChannel[],
    published_at: rest.published_at,
  };
}

function isUuid(v: unknown): v is string {
  return typeof v === "string" && uuidString.safeParse(v).success;
}

export function assertAudienceShape(audience: Record<string, unknown>): void {
  const kind = audience.kind;
  if (typeof kind !== "string") throw validationError("audience.kind is required");
  switch (kind) {
    case "whole_school":
      return;
    case "role":
      if (typeof audience.role !== "string" || !VALID_ROLES.has(audience.role)) {
        throw validationError("audience.role must be a valid school role");
      }
      return;
    case "roles": {
      if (!Array.isArray(audience.roles) || audience.roles.length === 0 || audience.roles.length > SCHOOL_ROLES.length) {
        throw validationError("audience.roles must be a non-empty array of school roles");
      }
      const seen = new Set<string>();
      for (const r of audience.roles) {
        if (typeof r !== "string" || !VALID_ROLES.has(r)) {
          throw validationError("audience.roles must contain only valid school roles");
        }
        if (seen.has(r)) throw validationError("audience.roles must not contain duplicates");
        seen.add(r);
      }
      return;
    }
    case "user":
      if (!isUuid(audience.user_id)) throw validationError("audience.user_id must be a UUID");
      return;
    case "people":
      if (!Array.isArray(audience.profile_ids) || audience.profile_ids.length === 0 || audience.profile_ids.length > 200) {
        throw validationError("audience.profile_ids must be a non-empty array of UUIDs (max 200)");
      }
      for (const pid of audience.profile_ids) {
        if (!isUuid(pid)) throw validationError("audience.profile_ids must contain only UUIDs");
      }
      return;
    case "class":
      if (!isUuid(audience.class_id)) throw validationError("audience.class_id must be a UUID");
      return;
    case "form_level":
      if (
        typeof audience.form_level !== "number" ||
        !Number.isInteger(audience.form_level) ||
        audience.form_level < 1 ||
        audience.form_level > 12
      ) {
        throw validationError("audience.form_level must be an integer between 1 and 12");
      }
      return;
    default:
      throw validationError("unsupported audience.kind");
  }
}

export async function createAnnouncement(
  tx: Tx,
  input: {
    tenantId: string;
    authorId: string;
    subject: string;
    body: string;
    audience: Record<string, unknown>;
    channels: AnnouncementChannel[];
  },
): Promise<AnnouncementRow> {
  assertAudienceShape(input.audience);
  if (!input.channels.includes("in_app")) throw validationError("in_app channel is required");
  if (input.audience.kind === "class") {
    const classId = input.audience.class_id as string;
    const cls = await tx.query(
      `SELECT 1 FROM classes WHERE tenant_id = $1 AND id = $2 AND active = true AND archived_at IS NULL`,
      [input.tenantId, classId],
    );
    if (!cls.rows[0]) {
      throw validationError("audience.class_id must reference an active class in this school");
    }
  }
  const res = await tx.query<AnnouncementRow>(
    `INSERT INTO communications_announcements (tenant_id, author_id, subject, body, audience, channels)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[])
     RETURNING ${COLS}`,
    [input.tenantId, input.authorId, input.subject.trim(), input.body.trim(), JSON.stringify(input.audience), input.channels],
  );
  const row = mapRow(res.rows[0]!);
  await recordSecurityEvent(tx, {
    eventType: "communications.announcement.created",
    actorUserId: input.authorId,
    tenantId: input.tenantId,
    detail: { announcementId: row.id, channels: row.channels, audienceKind: input.audience.kind },
  });
  return row;
}

export async function getAnnouncement(tx: Tx, tenantId: string, id: string): Promise<AnnouncementRow | null> {
  const res = await tx.query<AnnouncementRow>(`SELECT ${COLS} FROM communications_announcements WHERE tenant_id = $1 AND id = $2`, [
    tenantId,
    id,
  ]);
  return res.rows[0] ? mapRow(res.rows[0]) : null;
}

export async function listAnnouncementDeliveries(
  tx: Tx,
  tenantId: string,
  announcementId: string,
): Promise<AnnouncementDeliveryRow[]> {
  const res = await tx.query<AnnouncementDeliveryRow>(
    `SELECT id, tenant_id, announcement_id, channel, status, detail, created_at
       FROM communications_announcement_deliveries
      WHERE tenant_id = $1 AND announcement_id = $2
      ORDER BY created_at ASC, id ASC`,
    [tenantId, announcementId],
  );
  return res.rows;
}

export async function listAnnouncements(
  tx: Tx,
  input: {
    tenantId: string;
    publishedOnly?: boolean;
    limit: number;
    rawCursor?: unknown;
    cursorCreatedAt?: string;
    cursorId?: string;
    /** Poll filter (FIG-1875): only announcements written or published at or after this time (there is no edit). */
    since?: string | null;
    /**
     * Leave out personal notices: announcements whose audience is ONE person (`{"kind":"user",...}`, written by leave approvals,
     * behaviour entries and class promotion). The admin "Recently sent" list asks for this so the school's own announcements are
     * not pushed out of its few slots. Added to the WHERE only when asked, as a literal with no bind parameter, so without it the
     * query text, its parameters and the cursors it issues are exactly what they were. A cursor issued with the filter does not
     * fit a call without it (and the other way round): the cursor fingerprint covers the query text.
     */
    excludePersonal?: boolean;
  },
): Promise<{ announcements: AnnouncementRow[]; page: PageInfo }> {
  const page: PageInput = { limit: input.limit, rawCursor: input.rawCursor };
  let inner = input.publishedOnly
    ? `SELECT ${COLS} FROM communications_announcements WHERE tenant_id = $1 AND published_at IS NOT NULL`
    : `SELECT ${COLS} FROM communications_announcements WHERE tenant_id = $1`;
  const params: unknown[] = [input.tenantId];
  if (input.since) {
    params.push(input.since);
    inner += ` AND (created_at >= $2::timestamptz OR published_at >= $2::timestamptz)`;
  }
  // IS DISTINCT FROM, not <>: a row with no kind (the table's CHECK forbids it) would otherwise drop out through NULL.
  if (input.excludePersonal) inner += ` AND audience->>'kind' IS DISTINCT FROM 'user'`;
  const res = await pageQuery<AnnouncementRow>(
    tx,
    inner,
    params,
    {
      name: input.publishedOnly ? "announcements_published_created_desc" : "announcements_all_created_desc",
      expr: "q.created_at",
      type: "timestamptz",
      dir: "desc",
    },
    page,
  );
  return { announcements: res.rows.map(mapRow), page: res.page };
}

/** An announcement as the inbox lists it: the row plus when the signed-in user first marked it read (null until they do). */
export interface InboxAnnouncementRow extends AnnouncementRow {
  read_at: string | null;
}

export async function listVisiblePublished(
  tx: Tx,
  input: { tenantId: string; userId: string; limit: number; rawCursor?: unknown; since?: string | null },
): Promise<{ announcements: InboxAnnouncementRow[]; page: PageInfo }> {
  const page: PageInput = { limit: input.limit, rawCursor: input.rawCursor };
  // Poll filter (FIG-1875): a notice is "new" when it was published, or when the caller marked it read (their own `read_at`, so another
  // device's read shows up), at or after `since`. Added only when asked, so the query text and issued cursors are unchanged without it.
  const params: unknown[] = [input.tenantId, input.userId];
  let sinceSql = "";
  if (input.since) {
    params.push(input.since);
    sinceSql = ` AND (a.published_at >= $3::timestamptz OR r.read_at >= $3::timestamptz)`;
  }
  // `read_at` is the caller's own read row (W1.10d): the join is pinned to $2, and the table's RLS (user scope) refuses any
  // other person's row as well. One row per announcement (primary key (announcement_id, user_id)), so no duplicates.
  const inner = `SELECT ${COLS.split(", ").map((c) => `a.${c}`).join(", ")}, r.read_at
       FROM communications_announcements a
       LEFT JOIN communications_announcement_reads r
         ON r.tenant_id = a.tenant_id AND r.announcement_id = a.id AND r.user_id = $2
      WHERE a.tenant_id = $1 AND a.published_at IS NOT NULL
        AND (a.author_id = $2 OR public.communications_audience_reaches($1, a.audience, $2))${sinceSql}`;
  const res = await pageQuery<InboxAnnouncementRow>(
    tx,
    inner,
    params,
    {
      name: "announcements_inbox_published_desc",
      expr: "q.published_at",
      type: "timestamptz",
      dir: "desc",
    },
    page,
  );
  return {
    announcements: res.rows.map((r) => ({ ...mapRow(r), read_at: r.read_at ?? null })),
    page: res.page,
  };
}

export async function publishAnnouncement(
  tx: Tx,
  input: { tenantId: string; announcementId: string; actorUserId: string; settleDelaySeconds?: number },
): Promise<AnnouncementRow> {
  const res = await tx.query<AnnouncementRow>(
    `UPDATE communications_announcements SET published_at = now()
      WHERE tenant_id = $1 AND id = $2 AND published_at IS NULL
      RETURNING ${COLS}`,
    [input.tenantId, input.announcementId],
  );
  if (!res.rows[0]) {
    const existing = await getAnnouncement(tx, input.tenantId, input.announcementId);
    if (!existing) throw notFound("Announcement not found");
    if (existing.published_at) return existing;
    throw notFound("Announcement not found");
  }
  const row = mapRow(res.rows[0]);
  await recordSecurityEvent(tx, {
    eventType: "communications.announcement.published",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { announcementId: row.id, channels: row.channels },
  });
  if (row.channels.includes("push")) {
    await tx.query(
      `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after, enqueued_by_user_id)
       VALUES ($1, 'announcement.push', $2::jsonb, $3, now(), $4)
       ON CONFLICT (tenant_id, job_type, idempotency_key) DO NOTHING`,
      [
        input.tenantId,
        JSON.stringify({ announcementId: row.id }),
        `announcement.push:${row.id}`,
        input.actorUserId,
      ],
    );
  }
  if (row.channels.includes("sms")) {
    // The texts go out from the worker (docs/SMS.md): it finds the guardians the audience reaches, sends through the SMS service (the school's
    // monthly limit, the log) and writes the one `sms` delivery row, with counts only.
    await tx.query(
      `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after, enqueued_by_user_id)
       VALUES ($1, 'announcement.sms', $2::jsonb, $3, now(), $4)
       ON CONFLICT (tenant_id, job_type, idempotency_key) DO NOTHING`,
      [input.tenantId, JSON.stringify({ announcementId: row.id }), `announcement.sms:${row.id}`, input.actorUserId],
    );
  }
  if (row.channels.includes("email")) {
    await tx.query(
      `INSERT INTO communications_announcement_deliveries (tenant_id, announcement_id, channel, status, detail)
       VALUES ($1, $2, 'email', 'skipped_no_provider', $3::jsonb)`,
      [
        input.tenantId,
        row.id,
        JSON.stringify({ reason: "owner_disposition_pending", note: "E-mail announcement delivery awaits Stage 12 owner decision" }),
      ],
    );
  }
  return row;
}

export async function markRead(
  tx: Tx,
  input: { tenantId: string; announcementId: string; userId: string },
): Promise<void> {
  const ann = await getAnnouncement(tx, input.tenantId, input.announcementId);
  if (!ann || !ann.published_at) throw notFound("Announcement not found");
  const visible = await tx.query<{ ok: boolean }>(
    `SELECT (author_id = $2 OR public.communications_audience_reaches($1, audience, $2)) AS ok
       FROM communications_announcements WHERE tenant_id = $1 AND id = $3`,
    [input.tenantId, input.userId, input.announcementId],
  );
  if (!visible.rows[0]?.ok) throw notFound("Announcement not found");
  await tx.query(
    `INSERT INTO communications_announcement_reads (tenant_id, announcement_id, user_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (announcement_id, user_id) DO NOTHING`,
    [input.tenantId, input.announcementId, input.userId],
  );
}
