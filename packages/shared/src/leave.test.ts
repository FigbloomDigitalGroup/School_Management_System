import { describe, expect, it } from "vitest";
import { LEAVE_STATUS_LABEL, LEAVE_STATUS_TONE, splitLeaveRequests, type LeaveStatus } from "./leave";

describe("how a leave request reads", () => {
  it("has words and a tone for every status", () => {
    const statuses: LeaveStatus[] = ["pending", "approved", "rejected", "cancelled"];
    expect(statuses.map((s) => LEAVE_STATUS_LABEL[s])).toEqual(["Awaiting review", "Approved", "Rejected", "Cancelled"]);
    expect(statuses.map((s) => LEAVE_STATUS_TONE[s])).toEqual(["warn", "ok", "muted", "muted"]);
  });

  it("puts what awaits review apart from what has been reviewed or withdrawn, keeping their order", () => {
    const rows = [{ id: "a", status: "approved" }, { id: "b", status: "pending" }, { id: "c", status: "cancelled" }, { id: "d", status: "pending" }, { id: "e", status: "rejected" }] as const;
    const { pending, decided } = splitLeaveRequests(rows);
    expect(pending.map((r) => r.id)).toEqual(["b", "d"]);
    expect(decided.map((r) => r.id)).toEqual(["a", "c", "e"]);
  });
});
