import type { Tx } from "../../db/sql.js";
import type { PageInfo } from "../../http/pagination.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";

/**
 * A guardian's sick bay notices (W2.4, docs/SICK-BAY-NOTICES.md): what the school told them about a visit of their child
 * (`medical_notices`, written by `medical_notices_emit`, migration 138). Every function runs as the guardian under the table's
 * RESTRICTIVE policies (066): a row is the caller's own or it is not there, whatever the statement says. The per-child functions take a
 * learner id the route has ALREADY proven to be the caller's child (`assertMyChild`); nothing here takes a user id from the client.
 * A notice carries no complaint, no clinical detail and no name beyond the child's first word: only what the school chose to say.
 */

export type NoticeOutcome = "class" | "rest" | "home" | "hospital" | "admitted";

export interface FamilyHealthNotice {
  id: string;
  learner_id: string;
  visit_id: string;
  outcome: NoticeOutcome;
  title: string;
  body: string;
  created_at: string;
  read_at: string | null;
}

interface NoticeRow {
  id: string;
  learner_id: string;
  visit_id: string;
  outcome: NoticeOutcome;
  title: string;
  body: string;
  created_at: Date | string;
  read_at: Date | string | null;
}

const iso = (d: Date | string | null): string | null => (d === null ? null : d instanceof Date ? d.toISOString() : d);

/** The title every notice carries today. An older row from any earlier code has none, so the read never answers `null`. */
const DEFAULT_TITLE = "Sick bay visit";

/**
 * The caller's notices about one child, newest first (then newest id), keyset paged. `unreadOnly` keeps only the notices not yet read.
 * The cursor is bound to the school, the caller, the child and the filter, so it cannot be replayed under another.
 */
export async function listChildNotices(
  tx: Tx,
  input: { tenantId: string; userId: string; learnerId: string; unreadOnly: boolean; page: PageInput },
): Promise<{ notices: FamilyHealthNotice[]; page: PageInfo }> {
  const inner = `SELECT n.id, n.learner_id, n.visit_id, n.outcome, COALESCE(n.title, '${DEFAULT_TITLE}') AS title, n.summary AS body, n.created_at, n.read_at
       FROM public.medical_notices n
      WHERE n.tenant_id = $1 AND n.guardian_user_id = $2 AND n.learner_id = $3
        AND ($4::boolean IS FALSE OR n.read_at IS NULL)`;
  const res = await pageQuery<NoticeRow>(
    tx,
    inner,
    [input.tenantId, input.userId, input.learnerId, input.unreadOnly],
    { name: "family_health_notices_created_desc", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  const notices = res.rows.map(({ page_key: _pk, ...n }) => ({
    ...n,
    created_at: iso(n.created_at)!,
    read_at: iso(n.read_at),
  }));
  return { notices, page: res.page };
}

/**
 * How many notices the caller has not read, across their CURRENT children only: a child whose link was revoked or archived, or who
 * has left, stops counting (the join is `family_my_children()`, the one rule that decides "my child").
 */
export async function countUnreadNotices(tx: Tx, input: { tenantId: string; userId: string }): Promise<number> {
  const res = await tx.query<{ unread: number }>(
    `SELECT count(*)::int AS unread
       FROM public.medical_notices n
      WHERE n.tenant_id = $1 AND n.guardian_user_id = $2 AND n.read_at IS NULL
        AND n.learner_id IN (SELECT c.learner_id FROM public.family_my_children() c)`,
    [input.tenantId, input.userId],
  );
  return res.rows[0]?.unread ?? 0;
}

/** Marks the caller's own unread notices about one child read, and answers how many it marked (a second call marks none). */
export async function markChildNoticesRead(tx: Tx, input: { tenantId: string; userId: string; learnerId: string }): Promise<number> {
  const res = await tx.query(
    `UPDATE public.medical_notices SET read_at = now()
      WHERE tenant_id = $1 AND guardian_user_id = $2 AND learner_id = $3 AND read_at IS NULL`,
    [input.tenantId, input.userId, input.learnerId],
  );
  return res.rowCount ?? 0;
}
