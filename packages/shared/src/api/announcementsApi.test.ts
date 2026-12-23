import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAnnouncementsData, insertAnnouncement, sendAnnouncementPush, DEFAULT_CHANNELS } from "../adminAnnouncements";
import { initBackend, resetBackend } from "../backend";
import { announcementsCapabilities } from "../capabilities";
import { publishAnnouncement } from "../materials";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { activeApiChannels, reachFromApi, recentAnnouncementFromApi } from "./announcementsApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const A1 = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
const A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";

const stamp = { created_at: "2026-11-20T08:00:00Z", updated_at: "2026-11-20T08:00:00Z" };
const year = (o: Record<string, unknown> = {}) => ({ id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o });
const klass = (o: Record<string, unknown> = {}) => ({
  id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 2 West", form_level: 2, education_level: "secondary",
  pathway: null, stream: "West", class_teacher_staff_id: null, active: true, archived_at: null, ...stamp, ...o,
});
const announcement = (o: Record<string, unknown> = {}) => ({
  id: A1, tenant_id: T, author_id: "u1", subject: "Half-term closing", body: "School closes Friday.",
  audience: { kind: "whole_school" }, channels: ["in_app", "push"], published_at: "2026-11-22T09:00:00Z", created_at: "2026-11-22T09:00:00Z", ...o,
});
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

let api: FakeApi;
const P = `/v1/tenants/${T}`;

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

describe("capabilities & helpers", () => {
  it("shows the reach counts, attachments and the SMS channel but not the parents/learners/both choice on the API (the server ignores it), hides signatures, aiHelper and e-mail", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    expect(announcementsCapabilities()).toEqual({
      reachCounts: true, recipientsChoice: false, attachments: true, signatures: false, aiHelper: false, sms: true, smsAndEmail: false,
    });
  });

  it("always includes in_app in activeApiChannels", () => {
    expect(activeApiChannels({ in_app: false, push: true, sms: false, email: false })).toEqual(["in_app", "push"]);
    expect(activeApiChannels({ in_app: true, push: false, sms: true, email: true })).toEqual(["in_app", "sms", "email"]);
  });

  it("maps an API announcement to RecentAnnouncement", () => {
    expect(recentAnnouncementFromApi(announcement() as never)).toEqual({
      id: A1, subject: "Half-term closing", published_at: "2026-11-22T09:00:00Z",
    });
  });
});

describe("fetchAnnouncementsData on API", () => {
  it("loads current-year classes in year order, year groups, and recently published announcements", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [
        klass({ id: C1, name: "Form 2 West", form_level: 2, education_level: "secondary" }),
        klass({ id: C2, name: "Grade 1 East", form_level: 1, education_level: "primary" }),
      ]),
      [`GET ${P}/communications/announcements`]: list("announcements", [
        announcement({ id: A1, subject: "Older notice", published_at: "2026-11-20T08:00:00Z" }),
        announcement({ id: A2, subject: "Newer notice", published_at: "2026-11-22T10:00:00Z" }),
      ]),
    });

    const d = await fetchAnnouncementsData(T);
    expect(d.classes.map((c) => c.name)).toEqual(["Grade 1 East", "Form 2 West"]);
    expect(d.years.map((y) => y.key)).toEqual(["primary:1", "secondary:2"]);
    expect(d.recent.map((r) => r.subject)).toEqual(["Newer notice", "Older notice"]);
    expect(d.byRole).toEqual({ everyone: 0, parents: 0, students: 0, teachers: 0, staff: 0 });
    expect(api.calls.find((c) => c.path === `${P}/communications/announcements`)?.query.get("published")).toBe("true");
  });

  it("asks only for the school's own announcements: published, personal notices left out, the 5 newest", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
      [`GET ${P}/communications/announcements`]: list("announcements", [announcement()]),
    });
    await fetchAnnouncementsData(T);
    const calls = api.callsTo(`GET ${P}/communications/announcements`);
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0]!.query)).toEqual({ published: "true", exclude_personal: "true", limit: "5" });
  });

  it("shows the 5 newest of the rest when one-person notices are many (the server leaves them out; the page does not filter them itself)", async () => {
    // A server as the API now is: personal notices (audience kind user) are the newest rows, and exclude_personal=true drops them
    // before the limit is applied, so the five slots are all school announcements.
    const personal = Array.from({ length: 7 }, (_, i) =>
      announcement({ id: `p${i}`, subject: `Personal ${i}`, audience: { kind: "user", user_id: `u${i}` }, published_at: `2026-11-30T0${i}:00:00Z` }));
    const school = Array.from({ length: 6 }, (_, i) =>
      announcement({ id: `s${i}`, subject: `School ${i}`, audience: { kind: "whole_school" }, published_at: `2026-11-2${i}T09:00:00Z` }));
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
      [`GET ${P}/communications/announcements`]: (call) => {
        const rows = [...personal, ...school].filter((a) => call.query.get("exclude_personal") !== "true" || (a.audience as { kind: string }).kind !== "user");
        const newest = rows.sort((a, b) => String(b.published_at).localeCompare(String(a.published_at))).slice(0, Number(call.query.get("limit")));
        return list("announcements", newest);
      },
    });
    const d = await fetchAnnouncementsData(T);
    expect(d.recent.map((r) => r.subject)).toEqual(["School 5", "School 4", "School 3", "School 2", "School 1"]);
  });

  it("returns an empty class list without failing when a communication-only user cannot read classes (403)", async () => {
    boot({
      [`GET ${P}/academic-years`]: refused("forbidden", 403, "missing resource.academics.read"),
      [`GET ${P}/communications/announcements`]: list("announcements", [announcement()]),
    });

    const d = await fetchAnnouncementsData(T);
    expect(d.classes).toEqual([]);
    expect(d.years).toEqual([]);
    expect(d.recent).toHaveLength(1);
  });
});

const REACH = {
  everyone: 100,
  roles: [
    { role: "parent", accounts: 60 }, { role: "school_admin", accounts: 2 }, { role: "staff", accounts: 3 },
    { role: "student", accounts: 20 }, { role: "teacher", accounts: 10 },
  ],
  classes: [
    { class_id: C1, parents: 12, students: 9, staff: 3 },
    { class_id: C2, parents: 0, students: 0, staff: 1 },
  ],
  form_levels: [
    { form_level: 1, parents: 25, students: 18, staff: 4 },
    { form_level: 2, parents: 30, students: 22, staff: 5 },
  ],
  sms: {
    whole_school: 55,
    classes: [{ class_id: C1, phones: 11 }, { class_id: C2, phones: 0 }],
    form_levels: [{ form_level: 1, phones: 22 }, { form_level: 2, phones: 28 }],
  },
};

describe("reach counts (W2.18)", () => {
  it("maps accounts by role, and a class or year group as parents + learners + staff (the server sends to all of them)", () => {
    const years = [{ key: "primary:1", level: "primary", year: 1 }, { key: "secondary:2", level: "secondary", year: 2 }] as never;
    const r = reachFromApi(REACH, years);
    expect(r.byRole).toEqual({ everyone: 100, parents: 60, students: 20, teachers: 10, staff: 15 });
    expect(r.reachByClass.get(C1)).toEqual({ guardians: 12, students: 9, both: 24 });
    expect(r.reachByClass.get(C2)).toEqual({ guardians: 0, students: 0, both: 1 });
    // the server matches a year group on its number only: Grade 1 and Form 1 would both be level 1
    expect(r.reachByYear.get("primary:1")).toEqual({ guardians: 25, students: 18, both: 47 });
    expect(r.reachByYear.get("secondary:2")).toEqual({ guardians: 30, students: 22, both: 57 });
  });

  it("maps the phones a text reaches: the whole school, each class, and each year group by its number", () => {
    const years = [{ key: "primary:1", level: "primary", year: 1 }, { key: "secondary:2", level: "secondary", year: 2 }, { key: "primary:5", level: "primary", year: 5 }] as never;
    const sms = reachFromApi(REACH, years).sms!;
    expect(sms.wholeSchool).toBe(55);
    expect(sms.byClass.get(C1)).toBe(11);
    expect(sms.byClass.get(C2)).toBe(0);
    expect(sms.byYear.get("primary:1")).toBe(22);
    expect(sms.byYear.get("secondary:2")).toBe(28);
    expect(sms.byYear.has("primary:5")).toBe(false); // no row for that year group
  });

  it("has no phone counts, rather than zeros, from a server that sends no sms part", () => {
    const { sms: _sms, ...older } = REACH;
    expect(reachFromApi(older as never, []).sms).toBeNull();
  });

  it("leaves a year group with no reach row out, and counts staff as every role the composer's All staff sends to (teachers included)", () => {
    const years = [{ key: "primary:5", level: "primary", year: 5 }] as never;
    const r = reachFromApi({ ...REACH, roles: [{ role: "driver", accounts: 4 }, { role: "teacher", accounts: 7 }, { role: "parent", accounts: 1 }] }, years);
    expect(r.reachByYear.size).toBe(0);
    expect(r.byRole.staff).toBe(11);
    expect(r.byRole.teachers).toBe(7);
  });

  it("reads the reach with the composer's data, and marks it known", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [
        klass({ id: C1, name: "Form 2 West", form_level: 2, education_level: "secondary" }),
        klass({ id: C2, name: "Grade 1 East", form_level: 1, education_level: "primary" }),
      ]),
      [`GET ${P}/communications/announcements`]: list("announcements", [announcement()]),
      [`GET ${P}/communications/announcements/reach`]: { body: { reach: REACH } },
    });
    const d = await fetchAnnouncementsData(T);
    expect(d.reachKnown).toBe(true);
    expect(d.byRole.everyone).toBe(100);
    expect(d.reachByClass.get(C1)?.both).toBe(24);
    expect(d.reachByYear.get("secondary:2")?.both).toBe(57);
    expect(d.sms?.wholeSchool).toBe(55);
    expect(d.sms?.byYear.get("secondary:2")).toBe(28);
    expect(api.callsTo(`GET ${P}/communications/announcements/reach`)).toHaveLength(1);
  });

  it("shows no number, not a zero, when the reach is refused, and still loads everything else", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
      [`GET ${P}/communications/announcements`]: list("announcements", [announcement()]),
      [`GET ${P}/communications/announcements/reach`]: refused("forbidden", 403, "Missing permission"),
    });
    const d = await fetchAnnouncementsData(T);
    expect(d.reachKnown).toBe(false);
    expect(d.byRole.everyone).toBe(0);
    expect(d.classes).toHaveLength(1);
    expect(d.recent).toHaveLength(1);
  });
});

describe("insertAnnouncement, publishAnnouncement & sendAnnouncementPush on API", () => {
  const draft = {
    subject: "  Half-term closing  ",
    body: "  School closes Friday. \n",
    audience: { kind: "whole_school" as const },
    channels: DEFAULT_CHANNELS,
  };

  it("creates a draft and does not call publish when publishNow is false", async () => {
    boot({
      [`POST ${P}/communications/announcements`]: { status: 201, body: { announcement: announcement({ published_at: null }) } },
    });

    const id = await insertAnnouncement(T, "u1", draft, false);
    expect(id).toBe(A1);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.body).toEqual({
      subject: "Half-term closing",
      body: "School closes Friday.",
      audience: { kind: "whole_school" },
      channels: ["in_app", "push"],
    });
  });

  it("creates and immediately publishes when publishNow is true", async () => {
    boot({
      [`POST ${P}/communications/announcements`]: { status: 201, body: { announcement: announcement({ published_at: null }) } },
      [`POST ${P}/communications/announcements/${A1}/publish`]: { status: 200, body: { announcement: announcement() } },
    });

    const id = await insertAnnouncement(T, "u1", draft, true);
    expect(id).toBe(A1);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${P}/communications/announcements`,
      `POST ${P}/communications/announcements/${A1}/publish`,
    ]);
  });

  it("publishes an existing draft via publishAnnouncement", async () => {
    boot({
      [`POST ${P}/communications/announcements/${A1}/publish`]: { status: 200, body: { announcement: announcement() } },
    });

    await publishAnnouncement(A1, T);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${P}/communications/announcements/${A1}/publish`,
    ]);
  });

  it("treats sendAnnouncementPush as a no-op on API because publish already enqueues push", async () => {
    boot({});
    await sendAnnouncementPush(A1);
    expect(api.calls).toHaveLength(0);
  });
});
