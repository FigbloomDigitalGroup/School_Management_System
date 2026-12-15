import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { WriteError, type QueuedWrite } from "../queue";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { QUEUED_API_OPS, sendQueuedApiWrite } from "./queueApi";
import { createMemoryTokenStore } from "./tokenStore";
import { apiWriteAttendance } from "./attendanceApi";
import { apiSaveCbeEntries } from "./cbeGradebookApi";
import { apiSaveExamMarks } from "./gradesApi";
import { apiSendClassMessage } from "./noticesApi";

// The teacher writes have their own suites; here only the routing of a held write to the right one is checked.
vi.mock("./attendanceApi", () => ({ apiWriteAttendance: vi.fn(async () => {}) }));
vi.mock("./gradesApi", () => ({ apiSaveExamMarks: vi.fn(async () => {}) }));
vi.mock("./cbeGradebookApi", () => ({ apiSaveCbeEntries: vi.fn(async () => {}) }));
vi.mock("./noticesApi", () => ({ apiSendClassMessage: vi.fn(async () => "ann-1") }));

const T = "11111111-1111-4111-8111-111111111111";
const TRIP = "22222222-2222-4222-8222-222222222222";
const CLS = "33333333-3333-4333-8333-333333333333";
const TERM = "44444444-4444-4444-8444-444444444444";
const L1 = "55555555-5555-4555-8555-555555555555";
const EXAM = "66666666-6666-4666-8666-666666666666";
const SUBJ = "77777777-7777-4777-8777-777777777777";
const ASSESS = "88888888-8888-4888-8888-888888888888";
const STRAND = "99999999-9999-4999-8999-999999999999";

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

function queued(op: string, params: Record<string, string>, body: unknown): QueuedWrite {
  return {
    id: `w-${op}`,
    table: op,
    rows: [],
    idempotencyKey: `key-${op}`,
    api: { op, params, body, idempotencyKey: `key-${op}` },
    queuedAt: "2026-11-24T08:00:00Z",
    attempts: 0,
  };
}

describe("sendQueuedApiWrite", () => {
  it("lists transport and teacher offline ops", () => {
    expect(QUEUED_API_OPS).toEqual(["trip-event", "driver-location", "attendance", "marks", "cbe-results", "class-message"]);
  });

  it("replays trip-event and driver-location with tripId and handles out-of-order 409", async () => {
    boot({
      [`POST /v1/tenants/${T}/trips/${TRIP}/events`]: { status: 201, body: { event: { id: "e1" } } },
      [`POST /v1/tenants/${T}/trips/${TRIP}/driver-location`]: { status: 409, body: { error: { code: "conflict", message: "Out-of-order location" } } },
    });
    await sendQueuedApiWrite(queued("trip-event", { tenantId: T, tripId: TRIP }, { kind: "boarded", learner_id: L1 }));
    await expect(sendQueuedApiWrite(queued("driver-location", { tenantId: T, tripId: TRIP }, { lat: -1.2, lng: 36.8 }))).resolves.toBeUndefined();
    expect(api.callsTo(`POST /v1/tenants/${T}/trips/${TRIP}/events`)).toHaveLength(1);
  });

  it("dispatches attendance, marks, cbe-results, and class-message to their API writers", async () => {
    boot({});
    const reg = { classId: CLS, termId: TERM, date: "2026-11-24", marks: { [L1]: "present" }, notes: {} };
    await sendQueuedApiWrite(queued("attendance", { tenantId: T }, { reg, session: "morning", markedAt: "2026-11-24T07:00:00Z" }));
    expect(apiWriteAttendance).toHaveBeenCalledWith(reg, T, "morning", "2026-11-24T07:00:00Z");

    const rows = [{ exam_id: EXAM, student_id: L1, subject_id: SUBJ, score: 88 }];
    await sendQueuedApiWrite(queued("marks", { tenantId: T }, { classId: CLS, rows }));
    expect(apiSaveExamMarks).toHaveBeenCalledWith(rows, CLS, T);

    const results = [{ studentId: L1, strandId: STRAND, code: "ME" }];
    await sendQueuedApiWrite(queued("cbe-results", { tenantId: T }, { assessmentId: ASSESS, enteredBy: "u1", results, cleared: [], comments: [] }));
    expect(apiSaveCbeEntries).toHaveBeenCalledWith({ tenantId: T, assessmentId: ASSESS, enteredBy: "u1", results, cleared: [], comments: [] });

    await sendQueuedApiWrite(queued("class-message", { tenantId: T }, { classId: CLS, recipients: "all", subject: "Trip", body: "Bring lunch", draft: false }));
    expect(apiSendClassMessage).toHaveBeenCalledWith(T, CLS, "all", "Trip", "Bring lunch", false);
    expect(api.calls).toHaveLength(0);
  });

  it("refuses a held marks batch with no class, without calling the API", async () => {
    boot({});
    await expect(sendQueuedApiWrite(queued("marks", { tenantId: T }, { rows: [] }))).rejects.toMatchObject({ retryable: false });
  });

  it("rejects missing tenantId or unknown op with non-retryable WriteError", async () => {
    boot({});
    await expect(sendQueuedApiWrite(queued("attendance", {}, {}))).rejects.toMatchObject({ name: "WriteError", retryable: false });
    await expect(sendQueuedApiWrite(queued("weird-op", { tenantId: T }, {}))).rejects.toBeInstanceOf(WriteError);
  });
});
