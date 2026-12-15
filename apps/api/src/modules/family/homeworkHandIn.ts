import type { Tx } from "../../db/sql.js";
import { forbidden, notFound } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { currentClasses } from "./children.js";

/**
 * Marking one piece of homework done (W2.1, docs/HOMEWORK-HAND-IN.md). A learner, or the parent of a young learner, marks one
 * homework item done for one learner and takes that back. "Done" is a row of `homework_submissions` with `cleared_at` empty.
 * Every function takes a learner id that the route has ALREADY proven to be the caller's own child (assertMyChild) or the
 * caller's own learner (assertMyOwnLearner); each statement is still filtered by school and learner under the forced tenant policy.
 */

/** Who marked it, as the caller sees it: the caller, the learner, a parent, or the school. */
export type HomeworkDoneBy = "you" | "learner" | "family" | "school";
export type HomeworkMarkerRole = "student" | "family" | "staff";
type Reader = "family" | "student";

export const OLDER_LEARNER_MESSAGE = "Homework for older learners is marked by the learner";
const HOMEWORK_NOT_FOUND = "Homework not found";

/**
 * True when the class is a young one: Playgroup, pre-primary, or primary year 3 and below. For the levels they share this is the live
 * `is_young_class(level, year)` and the web's `isYoungLearner`; Playgroup (migration 180, the year before PP1) is added and is as young
 * as pre-primary. The API stores the level in `classes.education_level` and the year in `classes.form_level`. An unset level, or a
 * primary class with no year, is not young (a SQL NULL comparison is not true, as on Supabase). `c` is the classes alias.
 */
export const YOUNG_CLASS_SQL = (c: string): string =>
  `(${c}.education_level IN ('playgroup', 'pre_primary') OR (${c}.education_level = 'primary' AND ${c}.form_level <= 3))`;

/** What the caller reads of a mark: `done_by` is worded from the caller's side. */
export function doneByFor(
  mark: { marked_by: string | null; marked_by_role: HomeworkMarkerRole },
  caller: { userId: string; reader: Reader },
): HomeworkDoneBy {
  if (mark.marked_by !== null && mark.marked_by === caller.userId) return "you";
  // A learner has one live login; their own mark is theirs even if it was made by an earlier login of the same learner.
  if (caller.reader === "student" && mark.marked_by_role === "student") return "you";
  if (mark.marked_by_role === "student") return "learner";
  if (mark.marked_by_role === "family") return "family";
  return "school";
}

export interface HomeworkMark {
  done: boolean;
  done_by: HomeworkDoneBy | null;
  marked_at: string | null;
}

const NOT_DONE: HomeworkMark = { done: false, done_by: null, marked_at: null };

/**
 * The page's marks in one statement: whether the learner's class is young, and the uncleared marks on `homeworkIds`. The class
 * row is always there, so the answer has at least one row; a LEFT JOIN adds one row per mark (none when nothing is done).
 */
export async function pageMarks(
  tx: Tx,
  input: { tenantId: string; learnerId: string; classId: string; homeworkIds: readonly string[]; userId: string; reader: Reader },
): Promise<{ young: boolean; marks: Map<string, HomeworkMark> }> {
  const res = await tx.query<{
    young: boolean | null;
    homework_id: string | null;
    marked_by: string | null;
    marked_by_role: HomeworkMarkerRole | null;
    marked_at: Date | null;
  }>(
    `SELECT COALESCE(${YOUNG_CLASS_SQL("c")}, false) AS young, s.homework_id, s.marked_by, s.marked_by_role, s.marked_at
       FROM classes c
       LEFT JOIN homework_submissions s
              ON s.tenant_id = c.tenant_id AND s.learner_id = $3 AND s.cleared_at IS NULL AND s.homework_id = ANY($4::uuid[])
      WHERE c.tenant_id = $1 AND c.id = $2`,
    [input.tenantId, input.classId, input.learnerId, [...input.homeworkIds]],
  );
  const marks = new Map<string, HomeworkMark>();
  for (const r of res.rows) {
    if (r.homework_id === null || r.marked_by_role === null || r.marked_at === null) continue;
    marks.set(r.homework_id, {
      done: true,
      done_by: doneByFor({ marked_by: r.marked_by, marked_by_role: r.marked_by_role }, { userId: input.userId, reader: input.reader }),
      marked_at: r.marked_at.toISOString(),
    });
  }
  return { young: res.rows[0]?.young === true, marks };
}

export interface HomeworkDoneState extends HomeworkMark {
  homework_id: string;
  learner_id: string;
}

/** The current state of one learner's mark on one homework item, from the caller's side. */
export async function readHomeworkDone(
  tx: Tx,
  input: { tenantId: string; learnerId: string; homeworkId: string; userId: string; reader: Reader },
): Promise<HomeworkDoneState> {
  const res = await tx.query<{ marked_by: string | null; marked_by_role: HomeworkMarkerRole; marked_at: Date }>(
    `SELECT marked_by, marked_by_role, marked_at FROM homework_submissions
      WHERE tenant_id = $1 AND homework_id = $2 AND learner_id = $3 AND cleared_at IS NULL`,
    [input.tenantId, input.homeworkId, input.learnerId],
  );
  const row = res.rows[0];
  const mark: HomeworkMark = row
    ? { done: true, done_by: doneByFor(row, { userId: input.userId, reader: input.reader }), marked_at: row.marked_at.toISOString() }
    : NOT_DONE;
  return { homework_id: input.homeworkId, learner_id: input.learnerId, ...mark };
}

/**
 * Marks one homework item done, or takes the mark back, for one learner. The homework must be a non-archived item of the learner's
 * current-year class (404 otherwise). A parent may only do this for a young class (403 otherwise, before the homework is looked
 * up). Repeating the state that already holds changes no row and writes no audit event.
 */
export async function setHomeworkDone(
  tx: Tx,
  input: { tenantId: string; learnerId: string; homeworkId: string; done: boolean; reader: Reader; actorUserId: string; ip?: string | null },
): Promise<HomeworkDoneState> {
  const klass = (await currentClasses(tx, input.tenantId, [input.learnerId])).get(input.learnerId);
  if (!klass) throw notFound(HOMEWORK_NOT_FOUND);

  if (input.reader === "family") {
    const level = await tx.query<{ young: boolean | null }>(
      `SELECT ${YOUNG_CLASS_SQL("c")} AS young FROM classes c WHERE c.tenant_id = $1 AND c.id = $2`,
      [input.tenantId, klass.id],
    );
    if (level.rows[0]?.young !== true) throw forbidden(OLDER_LEARNER_MESSAGE);
  }

  const item = await tx.query<{ id: string }>(
    `SELECT id FROM homework_items WHERE tenant_id = $1 AND id = $2 AND class_id = $3 AND archived_at IS NULL`,
    [input.tenantId, input.homeworkId, klass.id],
  );
  if (!item.rows[0]) throw notFound(HOMEWORK_NOT_FOUND);

  const role: HomeworkMarkerRole = input.reader === "student" ? "student" : "family";
  const detail = { homeworkId: input.homeworkId, learnerId: input.learnerId, role };

  if (input.done) {
    // A new row, or the same row marked again after a clear. A row that is already done matches the WHERE and changes nothing.
    const written = await tx.query<{ id: string }>(
      `INSERT INTO homework_submissions (tenant_id, homework_id, learner_id, marked_by, marked_by_role)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, homework_id, learner_id) DO UPDATE
          SET cleared_at = NULL, cleared_by = NULL, marked_by = EXCLUDED.marked_by, marked_by_role = EXCLUDED.marked_by_role,
              marked_at = now(), updated_at = now()
        WHERE homework_submissions.cleared_at IS NOT NULL
       RETURNING id`,
      [input.tenantId, input.homeworkId, input.learnerId, input.actorUserId, role],
    );
    if (written.rows[0]) {
      await recordSecurityEvent(tx, {
        eventType: "academics.homework.marked_done",
        actorUserId: input.actorUserId,
        tenantId: input.tenantId,
        detail,
        ip: input.ip,
      });
    }
  } else {
    const cleared = await tx.query<{ id: string }>(
      `UPDATE homework_submissions SET cleared_at = now(), cleared_by = $4, updated_at = now()
        WHERE tenant_id = $1 AND homework_id = $2 AND learner_id = $3 AND cleared_at IS NULL
       RETURNING id`,
      [input.tenantId, input.homeworkId, input.learnerId, input.actorUserId],
    );
    if (cleared.rows[0]) {
      await recordSecurityEvent(tx, {
        eventType: "academics.homework.unmarked",
        actorUserId: input.actorUserId,
        tenantId: input.tenantId,
        detail,
        ip: input.ip,
      });
    }
  }

  return readHomeworkDone(tx, { tenantId: input.tenantId, learnerId: input.learnerId, homeworkId: input.homeworkId, userId: input.actorUserId, reader: input.reader });
}
