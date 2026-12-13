import type { Register } from "../attendance";
import type { AttendanceSession } from "../attendanceSession";
import { isRetryableStatus, WriteError, type QueuedWrite } from "../queue";
import type { ClassMessageRecipients } from "../teacherData";
import { apiWriteAttendance } from "./attendanceApi";
import { apiSaveCbeEntries } from "./cbeGradebookApi";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { apiSaveExamMarks, type ApiMarkRow } from "./gradesApi";
import { apiSendClassMessage } from "./noticesApi";

/**
 * Sends one write the offline queue held for the new API (the API side of queueSend.ts).
 *
 * Transport (`trip-event`, `driver-location`) and teacher writes (`attendance`, `marks`, `cbe-results`, `class-message`)
 * are held with their stored `Idempotency-Key` so offline retries never duplicate or get dropped.
 */

export type QueuedApiOp =
  | "trip-event"
  | "driver-location"
  | "attendance"
  | "marks"
  | "cbe-results"
  | "class-message";

export const QUEUED_API_OPS: readonly QueuedApiOp[] = [
  "trip-event",
  "driver-location",
  "attendance",
  "marks",
  "cbe-results",
  "class-message",
];

type AttendanceBody = { reg: Register; session?: AttendanceSession; markedAt?: string };
type MarksBody = { rows: readonly ApiMarkRow[]; classId?: string };
type CbeBody = {
  assessmentId: string;
  enteredBy: string;
  results: { studentId: string; strandId: string; code: string }[];
  cleared: { studentId: string; strandId: string }[];
  comments: { studentId: string; comment: string }[];
};
type ClassMessageBody = {
  classId: string;
  recipients: ClassMessageRecipients;
  subject: string;
  body: string;
  draft?: boolean;
};

export async function sendQueuedApiWrite(w: QueuedWrite): Promise<void> {
  const call = w.api;
  if (!call) {
    throw new WriteError("This was held by an older version of the app and cannot be sent to the new system.", false);
  }
  const { tenantId, tripId } = call.params;
  // The write's own key, as stored; `call.idempotencyKey` is the same value (an item stored before the key moved up to the write has only that one).
  const idempotencyKey = w.idempotencyKey ?? call.idempotencyKey;
  if (!tenantId) throw new WriteError("This held write does not say which school it was for.", false);
  try {
    if (call.op === "trip-event" || call.op === "driver-location") {
      if (!tripId) throw new WriteError("This held write does not say which school and trip it was for.", false);
      const path = call.op === "trip-event"
        ? "/v1/tenants/{tenantId}/trips/{tripId}/events"
        : "/v1/tenants/{tenantId}/trips/{tripId}/driver-location";
      await apiClient().post(path, { path: { tenantId, tripId }, body: call.body as never, idempotencyKey, tenantId });
    } else if (call.op === "attendance") {
      const body = (call.body ?? {}) as Partial<AttendanceBody>;
      if (!body.reg) throw new WriteError("This held register is missing its attendance rows.", false);
      await apiWriteAttendance(body.reg, tenantId, body.session ?? "morning", body.markedAt);
    } else if (call.op === "marks") {
      const body = (call.body ?? {}) as Partial<MarksBody>;
      if (!Array.isArray(body.rows) || !body.classId) {
        throw new WriteError("This held marks batch is missing its class or marks.", false);
      }
      await apiSaveExamMarks(body.rows, body.classId, tenantId);
    } else if (call.op === "cbe-results") {
      const body = (call.body ?? {}) as Partial<CbeBody>;
      if (!body.assessmentId) throw new WriteError("This held CBE grid does not say which assessment it is for.", false);
      await apiSaveCbeEntries({
        tenantId,
        assessmentId: body.assessmentId,
        enteredBy: body.enteredBy ?? "",
        results: body.results ?? [],
        cleared: body.cleared ?? [],
        comments: body.comments ?? [],
      });
    } else if (call.op === "class-message") {
      const body = (call.body ?? {}) as Partial<ClassMessageBody>;
      if (!body.classId || !body.recipients) {
        throw new WriteError("This held class message is missing its class or recipients.", false);
      }
      await apiSendClassMessage(tenantId, body.classId, body.recipients, body.subject ?? "", body.body ?? "", body.draft ?? false);
    } else {
      throw new WriteError(`Unknown held write "${call.op}".`, false);
    }
  } catch (err) {
    if (err instanceof WriteError) throw err;
    if (isApiError(err)) {
      // A held position older than one the server already has (it took this one, or a later one, while the phone was away): the server
      // keeps no history for a stale fix, so it is done with, not refused. Without this a replay after a crash shows as "could not be sent".
      if (call.op === "driver-location" && err.status === 409 && /out-of-order/i.test(err.message)) return;
      throw new WriteError(err.message, isRetryableStatus(err.status), err.status);
    }
    throw err;
  }
}
