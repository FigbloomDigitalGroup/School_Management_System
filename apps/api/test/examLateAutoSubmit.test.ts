import { describe, expect, it } from "vitest";
import { ATTEMPT_GRACE_SECONDS, attemptDeadline, isOverduePastGrace } from "../src/modules/academics/examWindow.js";
import { submitMyAttempt } from "../src/modules/student/exams.js";
import type { Tx } from "../src/db/sql.js";

function makeFakeExamTx(opts: {
  startedAt: Date;
  closesAt?: Date | null;
  durationMinutes?: number | null;
  extendedUntil?: Date | null;
  savedAnswers: Record<string, string>;
  dbNow: Date;
}) {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const attemptId = "11111111-1111-4111-8111-111111111111";
  const paperId = "22222222-2222-4222-8222-222222222222";
  const learnerId = "33333333-3333-4333-8333-333333333333";
  const tenantId = "44444444-4444-4444-8444-444444444444";

  const tx = {
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT id, paper_id, status")) {
        return {
          rowCount: 1,
          rows: [
            {
              id: attemptId,
              paper_id: paperId,
              status: "in_progress",
              created_at: opts.startedAt,
              submitted_at: null,
              extended_until: opts.extendedUntil ?? null,
              answers: opts.savedAnswers,
            },
          ],
        };
      }
      if (normalized.includes("FROM online_exam_papers p")) {
        return {
          rowCount: 1,
          rows: [
            {
              id: paperId,
              title: "Biology Paper 1",
              max_score: "10",
              class_id: "55555555-5555-4555-8555-555555555555",
              class_name: "Form 2",
              subject_id: "66666666-6666-4666-8666-666666666666",
              subject_name: "Biology",
              published_at: new Date("2027-01-10T08:00:00Z"),
              questions: [
                { id: "q1", prompt: "Capital?", kind: "mcq", options: ["Nairobi", "Mombasa"], correct_answer: "Nairobi", points: 5 },
                { id: "q2", prompt: "Mitochondria?", kind: "true_false", options: ["true", "false"], correct_answer: "true", points: 5 },
              ],
              kind: "exam",
              mode: "online",
              instructions: "",
              opens_at: null,
              closes_at: opts.closesAt ?? null,
              duration_minutes: opts.durationMinutes ?? null,
              results_released_at: null,
              db_now: opts.dbNow,
            },
          ],
        };
      }
      if (normalized.startsWith("SELECT a.paper_id, a.status, p.max_score")) {
        return {
          rowCount: 1,
          rows: [
            {
              paper_id: paperId,
              status: "in_progress",
              max_score: "10",
              questions: [
                { id: "q1", prompt: "Capital?", kind: "mcq", options: ["Nairobi", "Mombasa"], correct_answer: "Nairobi", points: 5 },
                { id: "q2", prompt: "Mitochondria?", kind: "true_false", options: ["true", "false"], correct_answer: "true", points: 5 },
              ],
            },
          ],
        };
      }
      if (normalized.startsWith("SELECT ($1::numeric >= 0")) {
        return { rowCount: 1, rows: [{ ok: true }] };
      }
      if (normalized.startsWith("UPDATE online_exam_attempts SET status = 'submitted'")) {
        updates.push({ sql: normalized, params });
        return {
          rowCount: 1,
          rows: [{ id: attemptId, status: "submitted", submitted_at: params[3] ?? opts.dbNow, auto_marked: true }],
        };
      }
      if (normalized.startsWith("INSERT INTO attempt_marks")) {
        updates.push({ sql: normalized, params });
        return { rowCount: 1, rows: [{ id: "77777777-7777-4777-8777-777777777777", score: String(params[2]) }] };
      }
      if (normalized.startsWith("INSERT INTO security_audit_events")) {
        updates.push({ sql: normalized, params });
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in test: ${normalized}`);
    },
  } as unknown as Tx;

  return { tx, updates, attemptId, learnerId, tenantId };
}

describe("Decision #7: late exam auto-submit at deadline", () => {
  it("respects office extended_until when computing attemptDeadline and grace cutoff", () => {
    const start = new Date("2027-02-01T08:00:00.000Z");
    const base = attemptDeadline(start, { duration_minutes: 30, closes_at: null });
    expect(base?.toISOString()).toBe("2027-02-01T08:30:00.000Z");

    const ext = new Date("2027-02-01T08:45:00.000Z");
    const extended = attemptDeadline(start, { duration_minutes: 30, closes_at: null }, ext);
    expect(extended?.toISOString()).toBe("2027-02-01T08:45:00.000Z");

    expect(isOverduePastGrace(extended, new Date(ext.getTime() + ATTEMPT_GRACE_SECONDS * 1000))).toBe(false);
    expect(isOverduePastGrace(extended, new Date(ext.getTime() + ATTEMPT_GRACE_SECONDS * 1000 + 1))).toBe(true);
  });

  it("auto-submits only already-saved answers as of deadline when past grace window, ignoring new answers", async () => {
    const startedAt = new Date("2027-02-01T08:00:00.000Z");
    const dbNow = new Date("2027-02-01T08:35:00.000Z"); // 5 min past 30m deadline (> 120s grace)
    const { tx, updates, attemptId, learnerId, tenantId } = makeFakeExamTx({
      startedAt,
      durationMinutes: 30,
      savedAnswers: { q1: "Nairobi" }, // saved before deadline; q2 was NOT saved
      dbNow,
    });

    const out = await submitMyAttempt(tx, {
      tenantId,
      actorUserId: "88888888-8888-4888-8888-888888888888",
      learnerId,
      attemptId,
      answers: { q1: "Nairobi", q2: "true" }, // late answers sent after grace MUST be ignored
      ip: null,
    });

    expect(out.status).toBe("submitted");
    expect(out.auto_submitted).toBe(true);
    expect(out.submitted_at).toBe("2027-02-01T08:30:00.000Z");
    const upd = updates.find((u) => u.sql.startsWith("UPDATE online_exam_attempts"));
    expect(upd?.params[1]).toBe(JSON.stringify({ q1: "Nairobi" }));
    expect(upd?.params[3]).toBe("2027-02-01T08:30:00.000Z");
    const markIns = updates.find((u) => u.sql.startsWith("INSERT INTO attempt_marks"));
    expect(markIns?.params[2]).toBe(5); // only q1 scored, not late q2
  });

  it("accepts new answers during the 120-second grace window", async () => {
    const startedAt = new Date("2027-02-01T08:00:00.000Z");
    const dbNow = new Date("2027-02-01T08:31:30.000Z"); // 90s past deadline (inside 120s grace)
    const { tx, updates, attemptId, learnerId, tenantId } = makeFakeExamTx({
      startedAt,
      durationMinutes: 30,
      savedAnswers: { q1: "Nairobi" },
      dbNow,
    });

    const out = await submitMyAttempt(tx, {
      tenantId,
      actorUserId: "88888888-8888-4888-8888-888888888888",
      learnerId,
      attemptId,
      answers: { q1: "Nairobi", q2: "true" },
      ip: null,
    });

    expect(out.status).toBe("submitted");
    expect(out.auto_submitted).toBeUndefined();
    const markIns = updates.find((u) => u.sql.startsWith("INSERT INTO attempt_marks"));
    expect(markIns?.params[2]).toBe(10); // both q1 and q2 accepted within grace
  });
});
