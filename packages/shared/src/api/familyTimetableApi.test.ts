import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { apiFetchChildTimetable } from "./familyTimetableApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const K1 = "a1111111-1111-4111-8111-111111111111";
const K2 = "a2222222-2222-4222-8222-222222222222";
const CLS = "c1111111-1111-4111-8111-111111111111";
const SUBJ = "e1111111-1111-4111-8111-111111111111";
const P = `/v1/tenants/${T}`;
const per = (learner: string) => `GET ${P}/me/children/${learner}/timetable`;

const slot = (day: number, start: string, name: string | null, teacher: string | null = "Mr Kamau") => ({
  day_of_week: day, starts_at: start, ends_at: "09:00", room: "R1", subject: { id: SUBJ, name }, teacher_name: teacher,
});
const timetable = (slots: unknown[]) => ({
  publication_id: "p1", version: 2, published_at: "2026-11-20T08:00:00Z", term_id: null, class: { id: CLS, name: "Form 1 East" }, slots,
});

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u-parent" }));
  setApiActiveTenant(T);
  return api;
}
const ok = (body: unknown): FakeReply => ({ body });

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("a parent's read of a child's timetable", () => {
  it("asks for the chosen child only and returns the Monday-to-Friday week with the class, the publication time and the period count", async () => {
    boot({
      [per(K1)]: ok({ timetable: timetable([slot(2, "10:00", "English"), slot(1, "08:00", "Mathematics"), slot(6, "08:00", "Saturday club")]) }),
      [per(K2)]: ok({ timetable: null }),
    });
    const view = await apiFetchChildTimetable(K1);
    expect(view).toMatchObject({ className: "Form 1 East", publishedAt: "2026-11-20T08:00:00Z", periods: 2 });
    expect(view!.week.Mon).toEqual([["08:00", "Mathematics", "R1", "Mr Kamau"]]);
    expect(view!.week.Tue).toEqual([["10:00", "English", "R1", "Mr Kamau"]]);
    expect(Object.keys(view!.week)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri"]);
    expect(api.callsTo(per(K1))).toHaveLength(1);
    expect(api.callsTo(per(K2))).toHaveLength(0);
  });

  it("is null, not an empty week, when the school has published nothing for the class (or the child has no class)", async () => {
    boot({ [per(K1)]: ok({ timetable: null }) });
    expect(await apiFetchChildTimetable(K1)).toBeNull();
  });

  it("tells a published timetable with no weekday periods (0 periods) from no timetable at all", async () => {
    boot({ [per(K1)]: ok({ timetable: timetable([slot(7, "09:00", "Sunday")]) }) });
    expect(await apiFetchChildTimetable(K1)).toMatchObject({ className: "Form 1 East", periods: 0 });
  });

  it("names a period with no subject name and keeps a missing teacher null", async () => {
    boot({ [per(K1)]: ok({ timetable: timetable([slot(3, "08:00", null, null)]) }) });
    expect((await apiFetchChildTimetable(K1))!.week.Wed).toEqual([["08:00", "Lesson", "R1", null]]);
  });

  it("lets the server's refusal through, with its words, for a learner who is not the parent's child", async () => {
    boot({ [per(K2)]: { status: 404, body: { error: { code: "not_found", message: "Learner not found." } } } });
    await expect(apiFetchChildTimetable(K2)).rejects.toMatchObject({ status: 404, message: "Learner not found." });
  });
});
