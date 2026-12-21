import {
  apiCancelLeaveRequest,
  apiDecideLeaveRequest,
  apiFetchAllLeaveRequests,
  apiFetchMyLeaveRequests,
  apiRequestLeave,
  apiReviewLeaveRequest,
} from "./api/leaveApi";

export type LeaveStatus = "pending" | "approved" | "rejected" | "cancelled";

export interface LeaveRequest {
  id: string;
  teacher_id: string;
  starts_on: string;
  ends_on: string;
  reason: string | null;
  status: LeaveStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_at: string;
  /** 'hr': approved (or cancelled) in Figbloom HR and written by its event (20261105800000); 'schools': the office's */
  source?: "schools" | "hr";
}

export interface LeaveRequestRow extends LeaveRequest {
  teacherName: string;
}

/** A teacher's own leave history, most recent first. */
export async function fetchMyLeaveRequests(teacherId: string): Promise<LeaveRequest[]> {
  return apiFetchMyLeaveRequests(teacherId);
}

export async function requestLeave(input: {
  tenantId: string; teacherId: string; startsOn: string; endsOn: string; reason: string;
}): Promise<void> {
  return apiRequestLeave(input);
}

/** Withdraws a request that's still pending — RLS also enforces this isn't allowed once reviewed. */
export async function cancelLeaveRequest(id: string): Promise<void> {
  return apiCancelLeaveRequest(id);
}

/** Every leave request in the school — what the principal's review screen is built from. */
export async function fetchAllLeaveRequests(tenantId: string): Promise<LeaveRequestRow[]> {
  return apiFetchAllLeaveRequests(tenantId);
}

export const LEAVE_STATUS_LABEL: Record<LeaveStatus, string> = {
  pending: "Awaiting review", approved: "Approved", rejected: "Rejected", cancelled: "Cancelled",
};

export type LeaveTone = "ok" | "warn" | "muted";
export const LEAVE_STATUS_TONE: Record<LeaveStatus, LeaveTone> = {
  pending: "warn", approved: "ok", rejected: "muted", cancelled: "muted",
};

/** Requests awaiting review, and everything else (reviewed or withdrawn), each in the order given. */
export function splitLeaveRequests<T extends Pick<LeaveRequest, "status">>(requests: readonly T[]): { pending: T[]; decided: T[] } {
  return { pending: requests.filter((r) => r.status === "pending"), decided: requests.filter((r) => r.status !== "pending") };
}

/**
 * Approves or rejects a request and tells the teacher in the app (the same `user`-audience notice a promotion sends), so
 * nobody finds out only by asking. The decision is recorded first; if only the notice fails, the decision stands and
 * `notifyError` says why the teacher was not told.
 */
export async function decideLeaveRequest(input: {
  tenantId: string;
  reviewerId: string;
  request: Pick<LeaveRequestRow, "id" | "teacher_id" | "starts_on" | "ends_on">;
  status: "approved" | "rejected";
  note: string;
}): Promise<{ notifyError: string | null }> {
  return apiDecideLeaveRequest(input);
}

export async function reviewLeaveRequest(
  id: string, reviewerId: string, status: "approved" | "rejected", note: string,
): Promise<void> {
  return apiReviewLeaveRequest(id, reviewerId, status, note);
}
