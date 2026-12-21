import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { ACTIVITY_NOT_BILLED_REASON_LABEL, apiFetchActivityReport, type ApiActivityReport } from "./activityReportApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FEE = "60000001-1111-4111-8111-111111111111";
const K = "a1111111-1111-4111-8111-111111111111";
const L3 = "53333333-3333-4333-8333-333333333333";
const U1 = "61111111-1111-4111-8111-111111111111";

const report: ApiActivityReport = {
  term_id: TERM,
  academic_year_id: YEAR,
  not_billed_list_limit: 50,
  activities: [
    {
      activity_id: K, name: "Karate", category: "sport", active: true, archived: false, fee_id: FEE, fee_name: "Activity fee", billable: true,
      patrons: [{ teacher_user_id: U1, full_name: "David Kamau" }], members: 3, price_minor: 150_000, price_source: "fee", learners_billed: 2, billed_minor: 300_000,
      invoice_status: { paid: 1, part_paid: 0, unpaid: 1, overdue: 0 }, members_not_billed_count: 1,
      members_not_billed: [{ learner_id: L3, admission_no: "ADM-3", full_name: "Carol Wanjiru", joined_on: "2026-05-20", reason: "joined_after_billing" }],
      participants: [
        { learner_id: L3, admission_no: "ADM-3", full_name: "Carol Wanjiru", class_name: "Grade 4 East", role: null, joined_on: "2026-05-20", billed: false, amount_minor: null, invoice_status: null, not_billed_reason: "joined_after_billing" },
      ],
    },
  ],
  unattributed: { lines: 0, learners: 0, billed_minor: 0 },
};

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U1 }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("the activities report on the API", () => {
  const path = (tenant: string) => `GET /v1/tenants/${tenant}/finance/reports/activities`;

  it("asks for the term, and returns the report object as the API wrote it", async () => {
    boot({ [path(T)]: { body: { activity_report: report } } });
    expect(await apiFetchActivityReport(TERM)).toEqual(report);
    const call = api.callsTo(path(T))[0]!;
    expect(call.query.get("term_id")).toBe(TERM);
    expect(call.headers["x-tenant-id"]).toBe(T);
  });

  it("reads another school when told which", async () => {
    boot({ [path(T2)]: { body: { activity_report: { ...report, activities: [] } } } });
    expect((await apiFetchActivityReport(TERM, T2)).activities).toEqual([]);
    expect(api.callsTo(path(T))).toHaveLength(0);
  });

  it("throws the API's refusal as the client's ApiError, and needs a school", async () => {
    boot({ [path(T)]: { status: 403, body: { error: { code: "forbidden", message: "You need the Fees area" } } } });
    await expect(apiFetchActivityReport(TERM)).rejects.toMatchObject({ code: "forbidden", status: 403 });
    api.on(path(T), { status: 404, body: { error: { code: "not_found", message: "Term not found" } } });
    await expect(apiFetchActivityReport(TERM)).rejects.toMatchObject({ code: "not_found" });
    setApiActiveTenant(null);
    await expect(apiFetchActivityReport(TERM)).rejects.toThrow("No active school selected.");
  });

  it("has a sentence for every reason a member can be unbilled", () => {
    const reasons = report.activities.flatMap((a) => a.members_not_billed.map((m) => m.reason));
    expect(reasons.every((r) => ACTIVITY_NOT_BILLED_REASON_LABEL[r].length > 0)).toBe(true);
    expect(Object.keys(ACTIVITY_NOT_BILLED_REASON_LABEL).sort()).toEqual(["joined_after_billing", "no_invoice", "not_on_invoice"]);
  });
});
