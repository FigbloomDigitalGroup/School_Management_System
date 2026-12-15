import type { Tx } from "../../db/sql.js";
import { validationError } from "../../http/errors.js";
import { toMinor } from "../finance/money.js";

/**
 * The optional sections of a published report card (W2.9, apps/api/docs/REPORT-CARDS-OPTIONS.md). Each function reads for ONE class and
 * term and answers only active members of the class. They are called by publishReportCard, and only for a section the caller switched on
 * (comments: whenever one exists), so a call with none of the new fields writes none of these keys.
 */

export interface ReportCardOptions {
  showPosition?: boolean;
  showAttendance?: boolean;
  showFees?: boolean;
  /** YYYY-MM-DD, or null/undefined to leave it off. */
  nextTermBegins?: string | null;
}

export interface Scope {
  tenantId: string;
  classId: string;
  termId: string;
}

const ACTIVE_MEMBER = `EXISTS (SELECT 1 FROM class_memberships cm
   WHERE cm.tenant_id = $1 AND cm.class_id = $2 AND cm.active = true AND cm.learner_id = LEARNER)`;

/**
 * The assessments the caller chose: each must be a published, un-archived assessment of this school, class and term. Anything else (another
 * school's id, a draft, an archived one, one of another class or term, a missing one) is the same refusal. Answers the ids sorted.
 */
export async function chosenAssessmentIds(tx: Tx, scope: Scope, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) throw validationError("An assessment can be chosen only once");
  if (unique.length === 0) return [];
  const res = await tx.query<{ id: string }>(
    `SELECT id FROM assessments
      WHERE tenant_id = $1 AND class_id = $2 AND term_id = $3 AND status = 'published' AND archived_at IS NULL
        AND id = ANY($4::uuid[])
      ORDER BY id`,
    [scope.tenantId, scope.classId, scope.termId, unique],
  );
  if (res.rows.length !== unique.length) {
    throw validationError("One of the chosen assessments is not published for this class and term");
  }
  return res.rows.map((r) => r.id);
}

export interface PositionSection {
  method: "mean_of_subject_percent";
  ranked: number;
  learners: Array<{ learner_id: string; mean_percent: number; position: number }>;
}

/**
 * Position in class. Per subject: the whole-percent average of score / max_score over the counted assessments; the learner's mean is the
 * whole-percent average of their subject averages; RANK() so equal means share a place and the next is skipped (1, 2, 2, 4), as on
 * Supabase. A learner with no scored mark is not ranked.
 */
export async function positionSection(tx: Tx, scope: Scope, assessmentIds: string[] | null): Promise<PositionSection> {
  const res = await tx.query<{ learner_id: string; mean_percent: number; position: number; ranked: number }>(
    `WITH pct AS (
       SELECT m.learner_id, a.subject_id, ROUND(AVG(m.score / a.max_score * 100)) AS subject_avg
         FROM assessments a
         JOIN mark_entries m ON m.assessment_id = a.id AND m.tenant_id = a.tenant_id
        WHERE a.tenant_id = $1 AND a.class_id = $2 AND a.term_id = $3 AND a.status = 'published' AND a.archived_at IS NULL
          AND ($4::uuid[] IS NULL OR a.id = ANY($4::uuid[]))
          AND m.score IS NOT NULL AND a.max_score > 0
          AND ${ACTIVE_MEMBER.replace("LEARNER", "m.learner_id")}
        GROUP BY m.learner_id, a.subject_id
     ), means AS (
       SELECT learner_id, ROUND(AVG(subject_avg))::int AS mean_percent FROM pct GROUP BY learner_id
     )
     SELECT learner_id, mean_percent, RANK() OVER (ORDER BY mean_percent DESC)::int AS position, COUNT(*) OVER ()::int AS ranked
       FROM means ORDER BY position, learner_id`,
    [scope.tenantId, scope.classId, scope.termId, assessmentIds],
  );
  return {
    method: "mean_of_subject_percent",
    ranked: res.rows[0]?.ranked ?? 0,
    learners: res.rows.map((r) => ({ learner_id: r.learner_id, mean_percent: r.mean_percent, position: r.position })),
  };
}

export interface AttendanceSection {
  mode: "session" | "day";
  learners: Array<{ learner_id: string; present: number; days: number }>;
}

/**
 * Attendance for the term, counted the school's way: the units of `attendance_counted_page` (migration 035: the school's percentage mode,
 * both registers, an afternoon absence of a learner signed out early left out), read a page at a time and added up per learner.
 */
export async function attendanceSection(tx: Tx, scope: Scope): Promise<AttendanceSection> {
  const mode = await tx.query<{ percentage_mode: "session" | "day" }>(
    `SELECT percentage_mode FROM attendance_settings WHERE tenant_id = $1`,
    [scope.tenantId],
  );
  const totals = new Map<string, { present: number; days: number }>();
  let after: { takenOn: string; learnerId: string; session: string } | null = null;
  for (;;) {
    const page: { rows: Array<{ learner_id: string; taken_on: string; session: string; here: boolean }> } = await tx.query(
      `SELECT learner_id, taken_on::text AS taken_on, session, here
         FROM attendance_counted_page($1::uuid, $2::uuid, $3::uuid, $4::date, $5::uuid, $6::text, 1001)`,
      [scope.tenantId, scope.termId, scope.classId, after?.takenOn ?? null, after?.learnerId ?? null, after?.session ?? null],
    );
    for (const r of page.rows) {
      const t = totals.get(r.learner_id) ?? { present: 0, days: 0 };
      t.days += 1;
      if (r.here) t.present += 1;
      totals.set(r.learner_id, t);
    }
    if (page.rows.length < 1001) break;
    const last = page.rows[page.rows.length - 1]!;
    after = { takenOn: last.taken_on, learnerId: last.learner_id, session: last.session };
  }
  const ids = [...totals.keys()];
  const active = ids.length
    ? await tx.query<{ learner_id: string }>(
        `SELECT learner_id FROM class_memberships
          WHERE tenant_id = $1 AND class_id = $2 AND active = true AND learner_id = ANY($3::uuid[])`,
        [scope.tenantId, scope.classId, ids],
      )
    : { rows: [] as Array<{ learner_id: string }> };
  const keep = new Set(active.rows.map((r) => r.learner_id));
  return {
    mode: mode.rows[0]?.percentage_mode ?? "session",
    learners: [...totals.entries()]
      .filter(([id]) => keep.has(id))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([learner_id, t]) => ({ learner_id, present: t.present, days: t.days })),
  };
}

export interface FeesSection {
  currency: "KES";
  learners: Array<{ learner_id: string; billed_minor: number; paid_minor: number }>;
}

/** The learner's live (not voided) invoice for the term. */
export async function feesSection(tx: Tx, scope: Scope): Promise<FeesSection> {
  const res = await tx.query<{ learner_id: string; billed: string; paid: string }>(
    `SELECT i.learner_id, i.total_minor::text AS billed, i.paid_minor::text AS paid
       FROM finance_invoices i
      WHERE i.tenant_id = $1 AND i.term_id = $3 AND i.voided_at IS NULL
        AND ${ACTIVE_MEMBER.replace("LEARNER", "i.learner_id")}
      ORDER BY i.learner_id`,
    [scope.tenantId, scope.classId, scope.termId],
  );
  return {
    currency: "KES",
    learners: res.rows.map((r) => ({ learner_id: r.learner_id, billed_minor: toMinor(r.billed), paid_minor: toMinor(r.paid) })),
  };
}

export interface CommentsSection {
  learners: Array<{ learner_id: string; teacher_comment: string | null; principal_comment: string | null }>;
}

/** The comments stored for the class and term (active members, a text on at least one side). Null when there are none. */
export async function commentsSection(tx: Tx, scope: Scope): Promise<CommentsSection | null> {
  const res = await tx.query<{ learner_id: string; teacher_comment: string | null; principal_comment: string | null }>(
    `SELECT c.learner_id, c.teacher_comment, c.principal_comment
       FROM report_card_comments c
      WHERE c.tenant_id = $1 AND c.class_id = $2 AND c.term_id = $3
        AND (c.teacher_comment IS NOT NULL OR c.principal_comment IS NOT NULL)
        AND ${ACTIVE_MEMBER.replace("LEARNER", "c.learner_id")}
      ORDER BY c.learner_id`,
    [scope.tenantId, scope.classId, scope.termId],
  );
  return res.rows.length ? { learners: res.rows } : null;
}
