import { initBackend, resetBackend, type Register } from "@figbloom/shared";
import { queue } from "../storage";
import { holdCbeGrid, holdClassMessage, holdMarks, holdRegister } from "./heldWrites";

jest.mock("../storage", () => ({
  queue: {
    enqueue: jest.fn(async () => ({})),
    enqueueApi: jest.fn(async () => ({})),
  },
}));

const mocked = queue as unknown as { enqueue: jest.Mock; enqueueApi: jest.Mock };

beforeEach(() => {
  mocked.enqueue.mockClear();
  mocked.enqueueApi.mockClear();
  resetBackend();
});

afterEach(() => {
  resetBackend();
});

const reg: Register = {
  classId: "c1",
  termId: "term1",
  date: "2026-11-24",
  marks: { l1: "present", l2: "absent" },
  notes: {},
};

describe("heldWrites", () => {
  it("queues API ops with enqueueApi when on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.example.test" });

    await holdRegister(reg, "t1", "u1", "afternoon");
    expect(mocked.enqueueApi).toHaveBeenCalledWith("attendance_afternoon", expect.objectContaining({
      op: "attendance",
      params: { tenantId: "t1" },
      body: expect.objectContaining({ reg, session: "afternoon" }),
    }));
    expect(mocked.enqueue).not.toHaveBeenCalled();

    await holdMarks([{ tenant_id: "t1", exam_id: "e1", student_id: "l1", subject_id: "s1", score: 85, entered_by: "u1" }], "t1", "c1");
    expect(mocked.enqueueApi).toHaveBeenCalledWith("marks", {
      op: "marks",
      params: { tenantId: "t1" },
      body: { rows: [{ exam_id: "e1", student_id: "l1", subject_id: "s1", score: 85 }], classId: "c1" },
    });

    await holdCbeGrid({
      tenantId: "t1",
      assessmentId: "a1",
      enteredBy: "u1",
      results: [{ studentId: "l1", strandId: "st1", code: "EE" }],
      comments: [{ studentId: "l1", comment: "  Keep it up  " }, { studentId: "l2", comment: "   " }],
    });
    expect(mocked.enqueueApi).toHaveBeenCalledWith("cbe_results", {
      op: "cbe-results",
      params: { tenantId: "t1" },
      body: {
        assessmentId: "a1",
        enteredBy: "u1",
        results: [{ studentId: "l1", strandId: "st1", code: "EE" }],
        cleared: [],
        comments: [{ studentId: "l1", comment: "Keep it up" }],
      },
    });

    await holdClassMessage({
      tenantId: "t1",
      authorId: "u1",
      classId: "c1",
      recipients: "both",
      subject: "  Closing  ",
      body: "  Next week  ",
    });
    expect(mocked.enqueueApi).toHaveBeenCalledWith("announcements", {
      op: "class-message",
      params: { tenantId: "t1" },
      body: { classId: "c1", recipients: "both", subject: "Closing", body: "Next week", draft: false },
    });
  });
});
