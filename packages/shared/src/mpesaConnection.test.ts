import { describe, expect, it } from "vitest";
import { ApiError } from "./api/errors";
import type { MpesaConnection } from "./api/mpesaConnectionApi";
import {
  EMPTY_MPESA_FORM, MPESA_ENVIRONMENTS, connectionErrorMessage, connectionStatus, environmentLabel, isConnectionForbidden, testOutcomeMessage, validateMpesaForm,
  type MpesaConnectionForm,
} from "./mpesaConnection";

const conn = (o: Partial<MpesaConnection> = {}): MpesaConnection => ({
  available: true, connected: false, shortcode_kind: null, shortcode: null, environment: null, verified: false, verified_at: null,
  last_test_outcome: null, last_tested_at: null, updated_at: null, ...o,
});
const saved = (o: Partial<MpesaConnection> = {}) =>
  conn({ connected: true, shortcode_kind: "paybill", shortcode: "522533", environment: "production", updated_at: "2026-12-14T08:00:00.000Z", ...o });

const apiError = (status: number, code: ConstructorParameters<typeof ApiError>[0]["code"], message: string) =>
  new ApiError({ status, code, message, requestId: "req-1", details: [], retryAfterSeconds: null });

describe("where a school stands", () => {
  it("says so plainly when this system keeps no school connections", () => {
    expect(connectionStatus(conn({ available: false }))).toMatchObject({ stage: "unavailable", tone: "muted", label: "Not available yet" });
    // unavailable wins over everything else: there is nothing the school can do
    expect(connectionStatus(conn({ available: false, connected: true, verified: true })).stage).toBe("unavailable");
  });

  it("never connected: parents still see how to pay by paybill", () => {
    const s = connectionStatus(conn());
    expect(s).toMatchObject({ stage: "not_connected", tone: "muted", label: "Not connected" });
    expect(s.detail).toContain("how to pay by paybill");
  });

  it("saved but not tested: the next step is the test", () => {
    const s = connectionStatus(saved());
    expect(s).toMatchObject({ stage: "needs_test", tone: "info", label: "Saved, not tested yet" });
    expect(s.detail).toContain("paybill 522533");
    expect(s.detail).toContain("Test the connection");
  });

  it("refused by Safaricom: a warning that says what to do", () => {
    const s = connectionStatus(saved({ last_test_outcome: "auth_failed" }));
    expect(s).toMatchObject({ stage: "refused", tone: "warn", label: "Safaricom refused the keys" });
    expect(s.detail).toContain("Enter them again");
  });

  it("tested: ready, and says where the money goes and which environment", () => {
    const live = connectionStatus(saved({ verified: true, verified_at: "2026-12-14T08:05:00.000Z", last_test_outcome: "ok" }));
    expect(live).toMatchObject({ stage: "ready", tone: "ok", label: "Ready" });
    expect(live.detail).toContain("straight to paybill 522533 (live (production))");
    expect(connectionStatus(saved({ environment: "sandbox", verified: true })).detail).toContain("testing (sandbox)");
  });

  it("an outage during a later test does not take a tested school back to untested", () => {
    expect(connectionStatus(saved({ verified: true, last_test_outcome: "unreachable" })).stage).toBe("ready");
  });

  it("names the environments for people", () => {
    expect(MPESA_ENVIRONMENTS.map((e) => e.value)).toEqual(["production", "sandbox"]);
    expect(environmentLabel("sandbox")).toBe("Testing (sandbox)");
    expect(environmentLabel(null)).toBe("");
    // the sandbox is not described as free: it has taken real money from a real phone
    expect(MPESA_ENVIRONMENTS.find((e) => e.value === "sandbox")!.hint).toContain("real money");
  });
});

describe("what the test found", () => {
  it("each outcome has its own sentence, and an outage is not blamed on the keys", () => {
    expect(testOutcomeMessage("ok")).toMatchObject({ tone: "ok" });
    expect(testOutcomeMessage("auth_failed")).toMatchObject({ tone: "warn" });
    const down = testOutcomeMessage("unreachable");
    expect(down.tone).toBe("warn");
    expect(down.text).toContain("says nothing about your keys");
  });
});

describe("checking the form before it is sent", () => {
  const good: MpesaConnectionForm = {
    shortcode: "522533",
    environment: "production",
    consumer_key: "aliceConsumerKey123",
    consumer_secret: "aliceConsumerSecret456",
    passkey: "alicePasskey789abcdef0123456789",
  };

  it("accepts a good form and sends exactly the five fields", () => {
    const r = validateMpesaForm(good);
    expect(r.errors).toEqual({});
    expect(r.input).toEqual(good);
  });

  it("removes the spaces and line breaks of a copy and paste around a value, and sends the clean value", () => {
    const r = validateMpesaForm({ ...good, shortcode: " 522533 ", consumer_key: "\taliceConsumerKey123\n", passkey: "alicePasskey789abcdef0123456789 " });
    expect(r.errors).toEqual({});
    expect(r.input).toMatchObject({ shortcode: "522533", consumer_key: "aliceConsumerKey123", passkey: "alicePasskey789abcdef0123456789" });
  });

  it("refuses an empty form field by field, each with its own sentence and none naming a value", () => {
    const r = validateMpesaForm(EMPTY_MPESA_FORM);
    expect(r.input).toBeNull();
    expect(Object.keys(r.errors).sort()).toEqual(["consumer_key", "consumer_secret", "passkey", "shortcode"]);
    expect(r.errors.consumer_key).toBe("Enter the consumer key.");
    expect(r.errors.consumer_secret).toBe("Enter the consumer secret.");
    expect(r.errors.passkey).toBe("Enter the passkey.");
  });

  it("refuses a paybill that is not 5 to 7 digits", () => {
    for (const shortcode of ["1234", "12345678", "12 345", "12a45", "٥٢٢٥٣٣"]) {
      expect(validateMpesaForm({ ...good, shortcode }).errors.shortcode, shortcode).toBe("A paybill number is 5 to 7 digits, with no spaces.");
    }
    expect(validateMpesaForm({ ...good, shortcode: "12345" }).errors.shortcode).toBeUndefined();
    expect(validateMpesaForm({ ...good, shortcode: "1234567" }).errors.shortcode).toBeUndefined();
  });

  it("refuses a secret with a space or line break inside it, one that is too short, and one that is too long", () => {
    expect(validateMpesaForm({ ...good, consumer_key: "alice consumer key" }).errors.consumer_key).toContain("no spaces or line breaks");
    expect(validateMpesaForm({ ...good, consumer_secret: "alice\nsecret12345" }).errors.consumer_secret).toContain("no spaces or line breaks");
    expect(validateMpesaForm({ ...good, passkey: "short" }).errors.passkey).toContain("too short");
    expect(validateMpesaForm({ ...good, consumer_key: "k".repeat(257) }).errors.consumer_key).toContain("too long");
    expect(validateMpesaForm({ ...good, consumer_key: "k".repeat(256) }).errors.consumer_key).toBeUndefined();
    expect(validateMpesaForm({ ...good, passkey: "p".repeat(512) }).errors.passkey).toBeUndefined();
    expect(validateMpesaForm({ ...good, passkey: "p".repeat(513) }).errors.passkey).toContain("too long");
  });

  it("never repeats what was typed in an error", () => {
    const r = validateMpesaForm({ ...good, consumer_key: "my secret key", consumer_secret: "x", passkey: "pass key value" });
    for (const message of Object.values(r.errors)) {
      expect(message).not.toMatch(/my secret key|pass key value/);
    }
  });
});

describe("what a failed call says", () => {
  it("a cancelled password confirmation changed nothing, and says so", () => {
    expect(connectionErrorMessage(apiError(403, "reauth_required", "Confirm your password to continue"), "save")).toBe("Your password was not confirmed, so nothing changed.");
  });

  it("someone who is not the finance administrator is told whose job it is", () => {
    const err = apiError(403, "forbidden", "Access denied");
    expect(connectionErrorMessage(err, "load")).toBe("Only the school's finance administrator can connect M-Pesa.");
    expect(isConnectionForbidden(err)).toBe(true);
    expect(isConnectionForbidden(apiError(409, "conflict", "x"))).toBe(false);
    expect(isConnectionForbidden(new Error("x"))).toBe(false);
  });

  it("uses the API's own sentence for a refusal it explains", () => {
    expect(connectionErrorMessage(apiError(409, "conflict", "A payment prompt is still in progress. Try again in a few minutes."), "disconnect")).toBe(
      "Could not disconnect M-Pesa: A payment prompt is still in progress. Try again in a few minutes.",
    );
    expect(connectionErrorMessage(apiError(400, "validation_error", "The production environment can only be used on the live system"), "save")).toBe(
      "Could not save the connection: The production environment can only be used on the live system",
    );
  });

  it("names the action for a fault of ours or a network failure", () => {
    expect(connectionErrorMessage(apiError(0, "network_error", "x"), "test")).toContain("Could not test the connection: Can't reach the server");
    expect(connectionErrorMessage(new Error("boom"), "load")).toBe("Could not load the M-Pesa connection: boom");
  });
});

describe("when it was last tested", () => {
  it("shows Nairobi time, and nothing for a missing or broken time", async () => {
    const { formatTestedAt } = await import("./mpesaConnection");
    expect(formatTestedAt("2026-12-14T08:05:00.000Z")).toMatch(/14 Dec.*11:05/);
    expect(formatTestedAt(null)).toBe("");
    expect(formatTestedAt(undefined)).toBe("");
    expect(formatTestedAt("not a date")).toBe("");
  });
});
