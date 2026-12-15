import type { Tx } from "../../db/sql.js";
import { conflict, forbidden, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { hasPermission, requirePermission, type AuthzContext } from "../rbac/authorize.js";
import { userIsClassTeacher } from "./attendance.js";
import { pageQuery, type Page, type PageInput } from "./pagination.js";
import { getClassById, getTermById } from "./structure.js";
import { TEACHING_READ } from "./teaching.js";

/**
 * Report card comments (W2.9, apps/api/docs/REPORT-CARDS-OPTIONS.md): a class teacher's and a principal's comment per learner, kept in
 * `report_card_comments` (migration 153) until a publication copies them into `figures.comments`. A published card never changes.
 */
export const COMMENT_MAX = 600;

export type CommentAuthority = "academics" | "class_teacher";

export interface CommentInput {
  learnerId: string;
  /** undefined = leave as is; null or blank = clear. */
  teacher?: string | null;
  principal?: string | null;
}

export interface PublicComment {
  learner_id: string;
  class_id: string;
  term_id: string;
  teacher_comment: string | null;
  principal_comment: string | null;
  updated_by: string | null;
  updated_at: string;
  /** null = nothing published for the class and term yet; true = the texts equal the newest publication's; false = changed since. */
  on_published_card: boolean | null;
}

type Row = {
  id: string;
  learner_id: string;
  class_id: string;
  term_id: string;
  teacher_comment: string | null;
  principal_comment: string | null;
  updated_by: string | null;
  updated_at: Date | string;
};

const iso = (v: Date | string) => (typeof v === "string" ? v : v.toISOString());

/**
 * Who may write a class's comments. A holder of `resource.academics.write` writes both texts. Otherwise the CLASS TEACHER of this class
 * (`resource.teaching.read` and `userIsClassTeacher`, the rule class promotion and early sign-outs use) writes the class teacher's text only.
 * Everyone else gets the standard audited 403, whether the class exists or not. Called before the body is read.
 */
export async function authoriseCommentWrite(tx: Tx, authz: AuthzContext, classId: string, ip: string | null): Promise<CommentAuthority> {
  if (await hasPermission(tx, authz, "resource.academics.write")) return "academics";
  if (
    authz.tenantId &&
    (await hasPermission(tx, authz, TEACHING_READ)) &&
    (await userIsClassTeacher(tx, { tenantId: authz.tenantId, userId: authz.userId, classId }))
  ) {
    return "class_teacher";
  }
  await requirePermission(tx, authz, "resource.academics.write", { ip, deferAudit: true });
  throw forbidden("Missing permission"); // not reached: requirePermission has refused; fails closed if it ever did not
}

/**
 * Has a card been published for this class and term? Today any publication counts. When drafts exist (W2.10) this becomes "a SENT
 * publication exists"; this is the only place that decides it.
 */
export async function classCardsPublished(tx: Tx, input: { tenantId: string; classId: string; termId: string }): Promise<boolean> {
  const res = await tx.query(
    `SELECT 1 FROM report_card_publications WHERE tenant_id = $1 AND class_id = $2 AND term_id = $3 LIMIT 1`,
    [input.tenantId, input.classId, input.termId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Trims; blank is "none". Over the limit is refused, never cut. */
function tidy(value: string | null | undefined, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const t = value.trim();
  if (t === "") return null;
  if (t.length > COMMENT_MAX) throw validationError(`${field} must be at most ${COMMENT_MAX} characters`);
  return t;
}

async function publishedTexts(tx: Tx, input: { tenantId: string; classId: string; termId: string }) {
  const res = await tx.query<{ figures: { comments?: { learners: Array<{ learner_id: string; teacher_comment: string | null; principal_comment: string | null }> } } }>(
    `SELECT figures FROM report_card_publications
      WHERE tenant_id = $1 AND class_id = $2 AND term_id = $3
      ORDER BY published_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.classId, input.termId],
  );
  const latest = res.rows[0];
  if (!latest) return null;
  return new Map((latest.figures.comments?.learners ?? []).map((l) => [l.learner_id, l] as const));
}

function mapRow(row: Row, published: Map<string, { teacher_comment: string | null; principal_comment: string | null }> | null): PublicComment {
  let on: boolean | null = null;
  if (published !== null) {
    const held = published.get(row.learner_id);
    on = (held?.teacher_comment ?? null) === row.teacher_comment && (held?.principal_comment ?? null) === row.principal_comment;
  }
  return {
    learner_id: row.learner_id,
    class_id: row.class_id,
    term_id: row.term_id,
    teacher_comment: row.teacher_comment,
    principal_comment: row.principal_comment,
    updated_by: row.updated_by,
    updated_at: iso(row.updated_at),
    on_published_card: on,
  };
}

const COLS = `id, learner_id, class_id, term_id, teacher_comment, principal_comment, updated_by, updated_at`;

/** The comments of one class and term (active members only, a text on at least one side), newest change first. */
export async function listReportCardComments(
  tx: Tx,
  input: { tenantId: string; classId: string; termId: string; page: PageInput },
): Promise<Page<PublicComment>> {
  await getClassById(tx, { tenantId: input.tenantId, classId: input.classId });
  await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const res = await pageQuery<{ id: string }>(
    tx,
    `SELECT ${COLS} FROM report_card_comments c
      WHERE c.tenant_id = $1 AND c.class_id = $2 AND c.term_id = $3
        AND (c.teacher_comment IS NOT NULL OR c.principal_comment IS NOT NULL)
        AND EXISTS (SELECT 1 FROM class_memberships cm
                     WHERE cm.tenant_id = c.tenant_id AND cm.class_id = c.class_id AND cm.learner_id = c.learner_id AND cm.active = true)`,
    [input.tenantId, input.classId, input.termId],
    { name: "report_card_comments", expr: "q.updated_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  const published = await publishedTexts(tx, input);
  return { items: (res.rows as unknown as Row[]).map((r) => mapRow(r, published)), page: res.page };
}

/**
 * Writes the comments of several learners of one class and term, all or nothing. See the design note for the rules: a learner who is not
 * an active member of the class is refused; after a publication the class teacher is refused (409) and the office is allowed; the class
 * teacher may not name the principal's text. Texts already stored change nothing and write no audit event.
 */
export async function saveReportCardComments(
  tx: Tx,
  input: {
    tenantId: string;
    classId: string;
    termId: string;
    authority: CommentAuthority;
    comments: CommentInput[];
    actorUserId: string;
    ip?: string | null;
  },
): Promise<PublicComment[]> {
  await getClassById(tx, { tenantId: input.tenantId, classId: input.classId });
  await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const seen = new Set<string>();
  for (const c of input.comments) {
    if (seen.has(c.learnerId)) throw validationError("A learner can appear only once");
    seen.add(c.learnerId);
    if (c.teacher === undefined && c.principal === undefined) throw validationError("Each entry needs a teacher_comment or a principal_comment");
    if (input.authority === "class_teacher" && c.principal !== undefined) {
      throw forbidden("Only the office writes the principal's comment");
    }
  }
  const texts = input.comments.map((c) => ({
    learnerId: c.learnerId,
    teacher: tidy(c.teacher, "teacher_comment"),
    principal: tidy(c.principal, "principal_comment"),
  }));
  const published = await classCardsPublished(tx, input);
  if (published && input.authority === "class_teacher") {
    throw conflict("The report cards of this class have been published. Ask the office to change a comment.");
  }
  const ids = texts.map((t) => t.learnerId);
  const members = await tx.query<{ learner_id: string }>(
    `SELECT learner_id FROM class_memberships
      WHERE tenant_id = $1 AND class_id = $2 AND active = true AND learner_id = ANY($3::uuid[])`,
    [input.tenantId, input.classId, ids],
  );
  if (members.rows.length !== ids.length) throw validationError("One or more learners are not in this class");

  const existing = await tx.query<Row>(
    `SELECT ${COLS} FROM report_card_comments
      WHERE tenant_id = $1 AND term_id = $2 AND class_id = $3 AND learner_id = ANY($4::uuid[])`,
    [input.tenantId, input.termId, input.classId, ids],
  );
  const byLearner = new Map(existing.rows.map((r) => [r.learner_id, r] as const));
  let set = 0;
  let cleared = 0;
  let teacherFields = 0;
  let principalFields = 0;
  for (const t of texts) {
    const before = byLearner.get(t.learnerId);
    const nextTeacher = t.teacher === undefined ? (before?.teacher_comment ?? null) : t.teacher;
    const nextPrincipal = t.principal === undefined ? (before?.principal_comment ?? null) : t.principal;
    const beforeTeacher = before?.teacher_comment ?? null;
    const beforePrincipal = before?.principal_comment ?? null;
    if (nextTeacher === beforeTeacher && nextPrincipal === beforePrincipal) continue;
    if (nextTeacher !== beforeTeacher) {
      teacherFields++;
      if (nextTeacher === null) cleared++; else set++;
    }
    if (nextPrincipal !== beforePrincipal) {
      principalFields++;
      if (nextPrincipal === null) cleared++; else set++;
    }
    await tx.query(
      `INSERT INTO report_card_comments (tenant_id, term_id, class_id, learner_id, teacher_comment, principal_comment, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, term_id, class_id, learner_id)
       DO UPDATE SET teacher_comment = EXCLUDED.teacher_comment, principal_comment = EXCLUDED.principal_comment,
                     updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [input.tenantId, input.termId, input.classId, t.learnerId, nextTeacher, nextPrincipal, input.actorUserId],
    );
  }
  if (set + cleared > 0) {
    await recordSecurityEvent(tx, {
      eventType: "academics.report_card_comments.saved",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        classId: input.classId,
        termId: input.termId,
        set,
        cleared,
        teacherFields,
        principalFields,
        afterPublication: published,
      },
      ip: input.ip,
    });
  }
  const after = await tx.query<Row>(
    `SELECT ${COLS} FROM report_card_comments
      WHERE tenant_id = $1 AND term_id = $2 AND class_id = $3 AND learner_id = ANY($4::uuid[])
      ORDER BY learner_id`,
    [input.tenantId, input.termId, input.classId, ids],
  );
  const heldTexts = await publishedTexts(tx, input);
  return after.rows.map((r) => mapRow(r, heldTexts));
}

/**
 * Clears every text the caller may change for the class and term (the class teacher's only, for a class teacher). The rows stay with
 * NULL texts. Answers how many texts were cleared; a class teacher is refused after a publication, as for a write.
 */
export async function clearReportCardComments(
  tx: Tx,
  input: { tenantId: string; classId: string; termId: string; authority: CommentAuthority; actorUserId: string; ip?: string | null },
): Promise<{ cleared: number }> {
  await getClassById(tx, { tenantId: input.tenantId, classId: input.classId });
  await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const published = await classCardsPublished(tx, input);
  if (published && input.authority === "class_teacher") {
    throw conflict("The report cards of this class have been published. Ask the office to change a comment.");
  }
  const both = input.authority === "academics";
  const res = await tx.query<{ teacher_cleared: boolean; principal_cleared: boolean }>(
    `WITH before AS (
       SELECT id, teacher_comment IS NOT NULL AS had_teacher, principal_comment IS NOT NULL AS had_principal
         FROM report_card_comments
        WHERE tenant_id = $1 AND term_id = $2 AND class_id = $3
          AND (teacher_comment IS NOT NULL OR ($4::boolean AND principal_comment IS NOT NULL))
          FOR UPDATE
     ), done AS (
       UPDATE report_card_comments c
          SET teacher_comment = NULL,
              principal_comment = CASE WHEN $4::boolean THEN NULL ELSE c.principal_comment END,
              updated_by = $5, updated_at = now()
         FROM before b WHERE c.id = b.id AND c.tenant_id = $1
       RETURNING b.had_teacher AS teacher_cleared, (b.had_principal AND $4::boolean) AS principal_cleared
     )
     SELECT teacher_cleared, principal_cleared FROM done`,
    [input.tenantId, input.termId, input.classId, both, input.actorUserId],
  );
  const teacherFields = res.rows.filter((r) => r.teacher_cleared).length;
  const principalFields = res.rows.filter((r) => r.principal_cleared).length;
  const cleared = teacherFields + principalFields;
  if (cleared > 0) {
    await recordSecurityEvent(tx, {
      eventType: "academics.report_card_comments.cleared",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { classId: input.classId, termId: input.termId, cleared, teacherFields, principalFields, afterPublication: published },
      ip: input.ip,
    });
  }
  return { cleared };
}
