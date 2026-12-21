import { describe, expect, it } from "vitest";
import { outcomeOf } from "./mpesaPay";

describe("outcomeOf", () => {
  it("is null while pending", () => {
    expect(outcomeOf({ status: "pending", failure_reason: null, mpesa_receipt: null })).toBeNull();
  });
  it("is success with the receipt code", () => {
    expect(outcomeOf({ status: "success", failure_reason: null, mpesa_receipt: "SFC1234ABC" })).toEqual({ kind: "success", receipt: "SFC1234ABC" });
  });
  it("uses the failure reason the callback recorded", () => {
    expect(outcomeOf({ status: "failed", failure_reason: "wrong_pin", mpesa_receipt: null })).toEqual({ kind: "failed", reason: "wrong_pin" });
    expect(outcomeOf({ status: "failed", failure_reason: "insufficient", mpesa_receipt: null })).toEqual({ kind: "failed", reason: "insufficient" });
  });
  it("falls back to the status when there is no usable reason", () => {
    expect(outcomeOf({ status: "cancelled", failure_reason: null, mpesa_receipt: null })).toEqual({ kind: "failed", reason: "cancelled" });
    expect(outcomeOf({ status: "timeout", failure_reason: null, mpesa_receipt: null })).toEqual({ kind: "failed", reason: "timeout" });
    expect(outcomeOf({ status: "failed", failure_reason: "something new", mpesa_receipt: null })).toEqual({ kind: "failed", reason: "unreachable" });
  });
});
