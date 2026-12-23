import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { apiFetchFeeRemovalPreview, apiRemoveFees, apiRestoreFees } from "./feeRemovalApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FEE = "60000001-1111-4111-8111-111111111111";
const FEE2 = "60000002-1111-4111-8111-111111111111";
const LINE1 = "70000001-1111-4111-8111-111111111111";
const LINE2 = "70000002-1111-4111-8111-111111111111";
const F = `/v1/tenants/${T}/finance`;
const PREVIEW = `GET ${F}/terms/${TERM}/fee-removal-preview`;
const RUN = `POST ${F}/fee-removals`;
const PUT_BACK = `POST ${F}/fee-restorations`;

const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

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
  resetBackend();
});

describe("apiFetchFeeRemovalPreview", () => {
  it("reads every fee, or the chosen fees' lines, and gives the preview as the API sent it", async () => {
    const preview = {
      term_id: TERM, academic_year_id: YEAR, fees: [], lines: [], lines_cut: false,
      totals: { lines: 0, can_remove: 0, can_remove_minor: 0, can_remove_chose: 0, blocked: 0, removed: 0 },
    };
    boot({ [PREVIEW]: { body: { fee_removal_preview: preview } } });
    expect(await apiFetchFeeRemovalPreview(TERM, undefined, T)).toEqual(preview);
    expect(api.callsTo(PREVIEW)[0]!.query.has("fee_ids")).toBe(false);
    await apiFetchFeeRemovalPreview(TERM, [], T);
    expect(api.callsTo(PREVIEW)[1]!.query.has("fee_ids")).toBe(false);
    await apiFetchFeeRemovalPreview(TERM, [FEE, FEE2, FEE], T);
    expect(api.callsTo(PREVIEW)[2]!.query.get("fee_ids")).toBe(`${FEE},${FEE2}`);
  });
});

describe("apiRemoveFees", () => {
  it("sends the term, the ticked lines (once each) and the trimmed reason, and gives the run back", async () => {
    const run = { invoices_changed: 2, lines_removed: 2, total_minor: 400_000, paid_invoices_changed: 0, skipped: [] };
    boot({ [RUN]: { status: 201, body: { fee_removal: run } } });
    expect(await apiRemoveFees({ termId: TERM, lineIds: [LINE1, LINE2, LINE1], reason: " Swimming is optional " }, T)).toEqual(run);
    expect(api.callsTo(RUN)[0]!.body).toEqual({ term_id: TERM, line_ids: [LINE1, LINE2], reason: "Swimming is optional" });
  });

  it("refuses no lines, too many lines or a short reason before asking the API", async () => {
    boot({ [RUN]: { status: 201, body: { fee_removal: {} } } });
    await expect(apiRemoveFees({ termId: TERM, lineIds: [], reason: "Swimming is optional" }, T)).rejects.toThrow("at least one fee");
    const many = Array.from({ length: 5001 }, (_, i) => `70000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    await expect(apiRemoveFees({ termId: TERM, lineIds: many, reason: "Swimming is optional" }, T)).rejects.toThrow("at most 5,000");
    await expect(apiRemoveFees({ termId: TERM, lineIds: [LINE1], reason: "ab" }, T)).rejects.toThrow("at least 3");
    await expect(apiRemoveFees({ termId: TERM, lineIds: [LINE1], reason: "x".repeat(301) }, T)).rejects.toThrow("at most 300");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words why the API refused", async () => {
    const input = { termId: TERM, lineIds: [LINE1], reason: "Swimming is optional" };
    const cases: Array<[ReturnType<typeof refused>, string]> = [
      [refused("forbidden", 403, "Forbidden"), "Only a school administrator"],
      [refused("conflict", 409, "An invoice changed while the fees were being taken off. Nothing was changed: try again."), "Nothing was changed: try again"],
      [refused("validation_error", 400, "line_ids must be fee lines on this term's invoices"), "not on this term's invoices any more"],
      [refused("validation_error", 400, "reason must be 3–300 characters"), "3 to 300 characters"],
      [refused("not_found", 404, "Term not found"), "term could not be found"],
    ];
    for (const [reply, said] of cases) {
      boot({ [RUN]: reply });
      await expect(apiRemoveFees(input, T)).rejects.toThrow(said);
    }
  });

  it("says a refused preview in words too", async () => {
    boot({ [PREVIEW]: refused("validation_error", 400, "fee_ids must be fees of this school") });
    await expect(apiFetchFeeRemovalPreview(TERM, [FEE], T)).rejects.toThrow("could not be found");
    boot({ [PREVIEW]: refused("forbidden", 403, "Forbidden") });
    await expect(apiFetchFeeRemovalPreview(TERM, [FEE], T)).rejects.toThrow("Only a school administrator");
  });
});

describe("apiRestoreFees (put a fee back, migration 210)", () => {
  it("sends the term, the ticked lines (once each) and the trimmed reason, and gives the run back", async () => {
    const run = { invoices_changed: 1, lines_restored: 1, total_minor: 200_000, skipped: [] };
    boot({ [PUT_BACK]: { status: 201, body: { fee_restoration: run } } });
    expect(await apiRestoreFees({ termId: TERM, lineIds: [LINE1, LINE1, LINE2], reason: " Billed after all " }, T)).toEqual(run);
    expect(api.callsTo(PUT_BACK)[0]!.body).toEqual({ term_id: TERM, line_ids: [LINE1, LINE2], reason: "Billed after all" });
  });

  it("refuses no lines, too many lines or a short reason before asking the API", async () => {
    boot({ [PUT_BACK]: { status: 201, body: { fee_restoration: {} } } });
    await expect(apiRestoreFees({ termId: TERM, lineIds: [], reason: "Billed after all" }, T)).rejects.toThrow("at least one fee to put back");
    const many = Array.from({ length: 5001 }, (_, i) => `70000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    await expect(apiRestoreFees({ termId: TERM, lineIds: many, reason: "Billed after all" }, T)).rejects.toThrow("at most 5,000");
    await expect(apiRestoreFees({ termId: TERM, lineIds: [LINE1], reason: "ab" }, T)).rejects.toThrow("at least 3");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words why the API refused", async () => {
    const input = { termId: TERM, lineIds: [LINE1], reason: "Billed after all" };
    const cases: Array<[ReturnType<typeof refused>, string]> = [
      [refused("forbidden", 403, "Forbidden"), "Only a school administrator can put a fee back"],
      [refused("conflict", 409, "An invoice changed"), "while the fees were being put back"],
      [refused("validation_error", 400, "line_ids must be fee lines on this term's invoices"), "not on this term's invoices any more"],
      [refused("validation_error", 400, "reason must be 3–300 characters"), "why the fee is being put back"],
      [refused("not_found", 404, "Term not found"), "term could not be found"],
    ];
    for (const [reply, said] of cases) {
      boot({ [PUT_BACK]: reply });
      await expect(apiRestoreFees(input, T)).rejects.toThrow(said);
    }
  });
});
