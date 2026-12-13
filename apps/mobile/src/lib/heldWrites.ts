import { onApi, type AttendanceSession, type ClassMessageRecipients, type Register } from "@figbloom/shared";
import { queue } from "../storage";
import { queuedRegister } from "./registerSession";

/**
 * Holding a teacher's write on the phone when there is no signal. On Supabase a held write is the rows to upsert, as it always
 * was. On the API build it is the call to make (packages/shared/src/api/queueApi.ts): Supabase rows would never send there.
 * Either way the queue sends it by itself once there is signal.
 */

/** A register: the session's table on Supabase, the `attendance` call on the API. */
export async function holdRegister(reg: Register, tenantId: string, takenBy: string, session: AttendanceSession): Promise<void> {
  const q = queuedRegister(reg, tenantId, takenBy, session);
  if (onApi()) {
    await queue.enqueueApi(q.table, { op: "attendance", params: { tenantId }, body: { reg, session, markedAt: new Date().toISOString() } });
    return;
  }
  await queue.enqueue(q.table, q.rows);
}

export interface HeldMarkRow {
  tenant_id: string; exam_id: string; student_id: string; subject_id: string; score: number | null; entered_by: string;
}

/** A class's marks for one subject of an exam. The API needs the class to find the paper. */
export async function holdMarks(rows: HeldMarkRow[], tenantId: string, classId: string): Promise<void> {
  if (onApi()) {
    const apiRows = rows.map((r) => ({ exam_id: r.exam_id, student_id: r.student_id, subject_id: r.subject_id, score: r.score }));
    await queue.enqueueApi("marks", { op: "marks", params: { tenantId }, body: { rows: apiRows, classId } });
    return;
  }
  await queue.enqueue("marks", rows);
}

export interface HeldCbeGrid {
  tenantId: string;
  assessmentId: string;
  enteredBy: string;
  results: { studentId: string; strandId: string; code: string }[];
  comments: { studentId: string; comment: string }[];
}

/**
 * A CBE grid's judged strands and comments. A cleared cell is never held: neither a Supabase upsert nor the API can take a strand
 * back to blank later, so it is left out here as it always was.
 */
export async function holdCbeGrid(g: HeldCbeGrid): Promise<void> {
  const comments = g.comments.filter((c) => c.comment.trim()).map((c) => ({ studentId: c.studentId, comment: c.comment.trim() }));
  if (onApi()) {
    await queue.enqueueApi("cbe_results", {
      op: "cbe-results",
      params: { tenantId: g.tenantId },
      body: { assessmentId: g.assessmentId, enteredBy: g.enteredBy, results: g.results, cleared: [], comments },
    });
    return;
  }
  if (g.results.length) {
    await queue.enqueue("cbe_results", g.results.map((r) => ({
      tenant_id: g.tenantId, assessment_id: g.assessmentId, student_id: r.studentId, strand_id: r.strandId,
      level_code: r.code, entered_by: g.enteredBy,
    })));
  }
  if (comments.length) {
    await queue.enqueue("cbe_assessment_comments", comments.map((c) => ({
      tenant_id: g.tenantId, assessment_id: g.assessmentId, student_id: c.studentId, comment: c.comment,
    })));
  }
}

/** A message to a class, published when it sends. */
export async function holdClassMessage(m: {
  tenantId: string; authorId: string; classId: string; recipients: ClassMessageRecipients; subject: string; body: string;
}): Promise<void> {
  if (onApi()) {
    await queue.enqueueApi("announcements", {
      op: "class-message",
      params: { tenantId: m.tenantId },
      body: { classId: m.classId, recipients: m.recipients, subject: m.subject.trim(), body: m.body.trim(), draft: false },
    });
    return;
  }
  await queue.enqueue("announcements", [{
    tenant_id: m.tenantId,
    author_id: m.authorId,
    subject: m.subject.trim(),
    body: m.body.trim(),
    audience: { kind: "class", class_id: m.classId, recipients: m.recipients },
    channels: ["in_app"],
    published_at: new Date().toISOString(),
  }]);
}
