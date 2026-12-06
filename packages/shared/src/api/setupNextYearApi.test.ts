import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { userMessage } from "./errors";
import { forgetApiSchools } from "./sessionApi";
import { classesToMake } from "../nextYearPlan";
import { apiCreateClassesInYear, apiEnsureAcademicYear, apiFetchNextYearSetup, apiSetUpNextYear, newClassesFromProposals } from "./setupApi";
import { createMemoryTokenStore } from "./tokenStore";

/**
 * "Set up next year": the year made without being made current, the classes made one by one in a chosen year, the plan read from what the
 * API answers, and what is said when the API refuses part-way. Same fake-API style as setupApi.test.ts.
 */

const T = "11111111-1111-4111-8111-111111111111";
const YEAR_26 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const YEAR_27 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TEACHER = "7e7e7e7e-7e7e-47e7-87e7-7e7e7e7e7e7e";
const P = `/v1/tenants/${T}`;

const stamp = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const year = (o: Record<string, unknown> = {}) => ({ id: YEAR_26, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o });
const year27 = (o: Record<string, unknown> = {}) => year({ id: YEAR_27, label: "2027", starts_on: "2027-01-01", ends_on: "2027-12-31", is_current: false, ...o });
const klass = (o: Record<string, unknown> = {}) => ({ id: "c1", tenantId: T, academic_year_id: YEAR_26, name: "Form 2 West", form_level: 2, education_level: "secondary", pathway: null, stream: "West", class_teacher_staff_id: TEACHER, room: null, active: true, archived_at: null, ...stamp, ...o });
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetApiSchools();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u" }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => { vi.unstubAllGlobals(); resetApiClient(); initBackend({ kind: "supabase" }); });

const posts = () => api.calls.filter((c) => c.method === "POST").map((c) => c.path.replace(P, ""));
const newClass = { name: "Form 3 East", level: "secondary" as const, formLevel: 3, pathway: null, stream: "East", room: null, classTeacherId: null };

describe("apiEnsureAcademicYear", () => {
  it("makes the year with the same label and dates Start a term uses, and never sets it current", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`POST ${P}/academic-years`]: { status: 201, body: { academic_year: year27() } },
    });
    const out = await apiEnsureAcademicYear(T, 2027);
    expect(out).toMatchObject({ created: true, year: { id: YEAR_27, is_current: false } });
    const [call] = api.callsTo(`POST ${P}/academic-years`);
    expect(call!.body).toEqual({ label: "2027", starts_on: "2027-01-01", ends_on: "2027-12-31" });
    expect(call!.body).not.toHaveProperty("is_current");
    expect(posts()).toEqual(["/academic-years"]);
  });

  it("is idempotent: a second call finds the year the first one made and makes nothing", async () => {
    const years = [year()];
    boot({
      [`GET ${P}/academic-years`]: () => list("academic_years", years),
      [`POST ${P}/academic-years`]: () => { years.push(year27()); return { status: 201, body: { academic_year: year27() } }; },
    });
    const first = await apiEnsureAcademicYear(T, 2027);
    const second = await apiEnsureAcademicYear(T, 2027);
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, year: { id: YEAR_27 } });
    expect(api.callsTo(`POST ${P}/academic-years`)).toHaveLength(1);
  });

  it("reuses a year that starts in that calendar year, whatever it is labelled", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year(), year27({ label: "Academic year 2027/28" })]) });
    expect(await apiEnsureAcademicYear(T, 2027)).toMatchObject({ created: false, year: { id: YEAR_27 } });
    expect(posts()).toEqual([]);
  });

  it("reads the years again and reuses the year when the API says it is already there (another tab made it a moment ago)", async () => {
    let reads = 0;
    boot({
      [`GET ${P}/academic-years`]: () => list("academic_years", ++reads === 1 ? [year()] : [year(), year27()]),
      [`POST ${P}/academic-years`]: refused("conflict", 409, "A year with that label exists"),
    });
    expect(await apiEnsureAcademicYear(T, 2027)).toMatchObject({ created: false, year: { id: YEAR_27 } });
  });

  it("says the API's words when it refuses the year: a 409 with no such year to reuse, a 400, a 403", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year()]), [`POST ${P}/academic-years`]: refused("conflict", 409, "The year overlaps another year") });
    expect(userMessage(await apiEnsureAcademicYear(T, 2027).then(() => null, (e: unknown) => e))).toBe("The year overlaps another year");
    api.on(`POST ${P}/academic-years`, refused("validation_error", 400, "starts_on must be before ends_on"));
    expect(userMessage(await apiEnsureAcademicYear(T, 2027).then(() => null, (e: unknown) => e))).toBe("starts_on must be before ends_on");
    api.on(`POST ${P}/academic-years`, refused("forbidden", 403, "Missing permission: resource.academics.write"));
    expect(await apiEnsureAcademicYear(T, 2027).then(() => null, (e: unknown) => e)).toMatchObject({ status: 403 });
  });
});

describe("apiCreateClassesInYear", () => {
  it("sends one class at a time into the year it is given, with exactly the fields of a class, no teacher, and a blank room as none", async () => {
    boot({ [`POST ${P}/classes`]: { status: 201, body: { school_class: klass() } } });
    const progress: string[] = [];
    const made = await apiCreateClassesInYear(T, YEAR_27, [
      { ...newClass, room: "  Block C-2 " },
      { name: "Grade 7", level: "junior_secondary", formLevel: 7, pathway: null, stream: null, room: "  ", classTeacherId: null },
      { name: "Grade 11 A", level: "senior_school", formLevel: 11, pathway: "stem", stream: "A", room: null, classTeacherId: null },
    ], (done, total) => progress.push(`${done}/${total}`));
    expect(made).toBe(3);
    expect(progress).toEqual(["1/3", "2/3", "3/3"]);
    expect(api.callsTo(`POST ${P}/classes`).map((c) => c.body)).toEqual([
      { academic_year_id: YEAR_27, name: "Form 3 East", form_level: 3, education_level: "secondary", pathway: null, stream: "East", room: "Block C-2", class_teacher_staff_id: null },
      { academic_year_id: YEAR_27, name: "Grade 7", form_level: 7, education_level: "junior_secondary", pathway: null, stream: null, room: null, class_teacher_staff_id: null },
      { academic_year_id: YEAR_27, name: "Grade 11 A", form_level: 11, education_level: "senior_school", pathway: "stem", stream: "A", room: null, class_teacher_staff_id: null },
    ]);
    // It does not read the years, make a year or set anything current: the year is the caller's.
    expect(api.calls.filter((c) => c.method !== "POST")).toHaveLength(0);
    expect(posts().every((p) => p === "/classes")).toBe(true);
  });

  it("makes nothing and asks nothing for an empty list", async () => {
    boot({});
    expect(await apiCreateClassesInYear(T, YEAR_27, [])).toBe(0);
    expect(api.calls).toHaveLength(0);
  });

  it("stops at the first refusal and says how many were made, in the API's words", async () => {
    let n = 0;
    boot({ [`POST ${P}/classes`]: () => (++n === 3 ? refused("conflict", 409, "A class with that name exists") : { status: 201, body: { school_class: klass() } }) });
    const four = ["A", "B", "C", "D"].map((name) => ({ ...newClass, name }));
    await expect(apiCreateClassesInYear(T, YEAR_27, four)).rejects.toThrow('2 of 4 classes were added. "C" was not: A class with that name exists');
    expect(api.callsTo(`POST ${P}/classes`)).toHaveLength(3);
  });

  it("passes the API's own error on, untouched, when the first class is refused (400 and 409)", async () => {
    boot({ [`POST ${P}/classes`]: refused("validation_error", 400, "The year-group is not valid for the level") });
    expect(await apiCreateClassesInYear(T, YEAR_27, [newClass, newClass]).then(() => null, (e: unknown) => e)).toMatchObject({ code: "validation_error", status: 400, message: "The year-group is not valid for the level" });
    api.on(`POST ${P}/classes`, refused("conflict", 409, "A class with that name exists"));
    expect(await apiCreateClassesInYear(T, YEAR_27, [newClass]).then(() => null, (e: unknown) => e)).toMatchObject({ code: "conflict", status: 409, message: "A class with that name exists" });
  });

  it("names the 403 for a person without the Academics right, and does not go on", async () => {
    boot({ [`POST ${P}/classes`]: refused("forbidden", 403, "Missing permission: resource.academics.write") });
    expect(await apiCreateClassesInYear(T, YEAR_27, [newClass, newClass]).then(() => null, (e: unknown) => e)).toMatchObject({ status: 403 });
    expect(api.callsTo(`POST ${P}/classes`)).toHaveLength(1);
  });
});

describe("apiFetchNextYearSetup", () => {
  const classesIn = (yearId: string, items: unknown[]) => ({ [`GET ${P}/classes`]: (call: { query: URLSearchParams }) => (call.query.get("academicYearId") === yearId ? list("classes", items) : list("classes", [])) });
  const levels = ["pre_primary", "primary", "junior_secondary", "senior_school", "secondary"] as const;

  it("proposes next year's classes from this year's active classes when the school has no next year yet, and says the year will be made", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year(), year({ id: "old", label: "2025", starts_on: "2025-01-01", ends_on: "2025-12-31", is_current: false })]),
      ...classesIn(YEAR_26, [klass({ id: "e", name: "Form 1 East", form_level: 1, stream: "East" }), klass({ id: "f4", name: "Form 4", form_level: 4, stream: null })]),
    });
    const out = await apiFetchNextYearSetup(T, [...levels]);
    expect(out.currentYear).toEqual({ id: YEAR_26, label: "2026", number: 2026 });
    expect(out.target).toEqual({ number: 2027, label: "2027", startsOn: "2027-01-01", endsOn: "2027-12-31", yearId: null });
    // One row each for the year-group above, then the same year-group again where no class feeds it: Form 1 (the entry year) and Form 4 (nothing below it here).
    expect(out.rows.map((r) => `${r.sourceName}:${r.kind}${r.kind === "new" ? `:${r.purpose}` : ""}`)).toEqual(["Form 1 East:new:above", "Form 1 East:new:intake", "Form 4:graduating", "Form 4:new:repeat"]);
    expect(out.rows[0]).toMatchObject({ name: "Form 2 East", level: "secondary", formLevel: 2, stream: "East" });
    expect(out.rows[1]).toMatchObject({ name: "Form 1 East", level: "secondary", formLevel: 1, stream: "East", key: "e:again" });
    expect(out.madeCount).toBe(0);
    expect(out.madeNames).toEqual([]);
    // Nothing is written, and next year's classes are not read when next year does not exist.
    expect(api.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(api.callsTo(`GET ${P}/classes`).map((c) => c.query.get("academicYearId"))).toEqual([YEAR_26]);
    expect(api.callsTo(`GET ${P}/classes`)[0]!.query.get("active")).toBe("true");
  });

  it("reads next year's classes when the year exists, marks the ones it has as already made, and says how many it has", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year(), year27()]),
      [`GET ${P}/classes`]: (call) => list("classes", call.query.get("academicYearId") === YEAR_27
        ? [klass({ id: "e27", academic_year_id: YEAR_27, name: "Form 2 East", form_level: 2, stream: "East" }), klass({ id: "x27", academic_year_id: YEAR_27, name: "Hall", form_level: 3, stream: "Z" })]
        : [klass({ id: "e", name: "Form 1 East", form_level: 1, stream: "East" }), klass({ id: "w", name: "Form 1 West", form_level: 1, stream: "West" })]),
    });
    const out = await apiFetchNextYearSetup(T, [...levels]);
    expect(out.target).toMatchObject({ number: 2027, yearId: YEAR_27 });
    expect(out.rows.map((r) => `${r.sourceName}:${r.kind}${r.kind === "new" ? `:${r.purpose}` : ""}`)).toEqual(["Form 1 East:already", "Form 1 East:new:intake", "Form 1 West:new:above", "Form 1 West:new:intake"]);
    expect(out.madeCount).toBe(2);
    expect(out.madeNames).toEqual(["Form 2 East", "Hall"]);
    expect(api.callsTo(`GET ${P}/classes`).map((c) => c.query.get("academicYearId")).sort()).toEqual([YEAR_26, YEAR_27].sort());
  });

  it("has no next year to speak of while no academic year is current", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year({ is_current: false })]) });
    expect(await apiFetchNextYearSetup(T, [...levels])).toEqual({ currentYear: null, target: null, rows: [], madeNames: [], madeCount: 0 });
    expect(api.callsTo(`GET ${P}/classes`)).toHaveLength(0);
  });

  it("targets the calendar year after the current one even when a later year is further away", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year(), year({ id: "far", label: "2029", starts_on: "2029-01-01", ends_on: "2029-12-31", is_current: false })]), ...classesIn(YEAR_26, []) });
    const out = await apiFetchNextYearSetup(T, [...levels]);
    expect(out.target).toMatchObject({ number: 2027, yearId: null });
  });

  it("proposes nothing for a class whose next year-group is a level the school does not teach", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      ...classesIn(YEAR_26, [klass({ id: "g9", name: "Grade 9 A", form_level: 9, education_level: "junior_secondary", stream: "A" })]),
    });
    const out = await apiFetchNextYearSetup(T, ["pre_primary", "primary", "junior_secondary"]);
    expect(out.rows[0]).toMatchObject({ kind: "graduating", reason: "outside", aboveLabel: "Grade 10" });
  });
});

describe("apiSetUpNextYear", () => {
  it("makes the year, then each class, and makes nothing current, touches no learner, term, teacher or subject", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`POST ${P}/academic-years`]: { status: 201, body: { academic_year: year27() } },
      [`POST ${P}/classes`]: { status: 201, body: { school_class: klass() } },
    });
    const out = await apiSetUpNextYear(T, 2027, [newClass, { ...newClass, name: "Form 3 West", stream: "West" }]);
    expect(out).toMatchObject({ yearMade: true, classesMade: 2, year: { id: YEAR_27, is_current: false } });
    expect(posts()).toEqual(["/academic-years", "/classes", "/classes"]);
    expect(api.callsTo(`POST ${P}/classes`).every((c) => (c.body as { academic_year_id: string }).academic_year_id === YEAR_27)).toBe(true);
    expect(api.calls.some((c) => c.path.includes("set-current") || c.path.includes("class-memberships") || c.path.includes("academic-terms") || c.path.includes("teaching-assignments"))).toBe(false);
  });

  it("reuses a year that is already there and makes only the classes", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year(), year27()]), [`POST ${P}/classes`]: { status: 201, body: { school_class: klass() } } });
    const out = await apiSetUpNextYear(T, 2027, [newClass]);
    expect(out).toMatchObject({ yearMade: false, classesMade: 1 });
    expect(posts()).toEqual(["/classes"]);
  });

  it("makes no class when the year is refused, and says the API's words", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year()]), [`POST ${P}/academic-years`]: refused("conflict", 409, "The year overlaps another year") });
    await expect(apiSetUpNextYear(T, 2027, [newClass])).rejects.toMatchObject({ message: "The year overlaps another year" });
    expect(api.callsTo(`POST ${P}/classes`)).toHaveLength(0);
  });

  it("leaves the year and the classes before a refusal, says how many were made, and a second run makes only the rest", async () => {
    const years = [year()];
    const inYear27: unknown[] = [];
    let n = 0;
    boot({
      [`GET ${P}/academic-years`]: () => list("academic_years", years),
      [`POST ${P}/academic-years`]: () => { years.push(year27()); return { status: 201, body: { academic_year: year27() } }; },
      [`POST ${P}/classes`]: (call) => {
        const name = (call.body as { name: string }).name;
        if (name === "C" && ++n === 1) return refused("conflict", 409, "A class with that name exists");
        inYear27.push(klass({ academic_year_id: YEAR_27, name }));
        return { status: 201, body: { school_class: klass() } };
      },
    });
    const three = ["A", "B", "C"].map((name) => ({ ...newClass, name }));
    await expect(apiSetUpNextYear(T, 2027, three)).rejects.toThrow('2 of 3 classes were added. "C" was not: A class with that name exists');
    expect(years).toHaveLength(2);
    // Run again with the rest: the year is found, not made again, and only C is sent.
    const again = await apiSetUpNextYear(T, 2027, [three[2]!]);
    expect(again).toMatchObject({ yearMade: false, classesMade: 1 });
    expect(api.callsTo(`POST ${P}/academic-years`)).toHaveLength(1);
    expect(api.callsTo(`POST ${P}/classes`).map((c) => (c.body as { name: string }).name)).toEqual(["A", "B", "C", "C"]);
    expect(inYear27).toHaveLength(3);
  });
});

describe("the classes proposed for the same year-group again, made through the API", () => {
  const levels = ["pre_primary", "primary", "junior_secondary", "senior_school", "secondary"] as const;
  const senior = (o: Record<string, unknown> = {}) => klass({ id: "g10", name: "Grade 10 A", form_level: 10, education_level: "senior_school", pathway: "stem", stream: "A", room: " Lab 2 ", ...o });

  it("makes the new-intake and repeat classes with the level, year-group, pathway, stream and room of the class they come from, and no class teacher", async () => {
    const inYear27: unknown[] = [];
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year(), year27()]),
      [`GET ${P}/classes`]: (call) => list("classes", call.query.get("academicYearId") === YEAR_27 ? inYear27 : [
        klass({ id: "e", name: "Form 1 East", form_level: 1, stream: "East", room: "Hall 3" }), senior(),
      ]),
      [`POST ${P}/classes`]: (call) => {
        const b = call.body as Record<string, unknown>;
        inYear27.push(klass({ id: `n${inYear27.length}`, academic_year_id: YEAR_27, name: b.name, form_level: b.form_level, education_level: b.education_level, pathway: b.pathway, stream: b.stream }));
        return { status: 201, body: { school_class: klass() } };
      },
    });
    const setup = await apiFetchNextYearSetup(T, [...levels]);
    expect(setup.rows.map((r) => `${r.sourceName}:${r.kind === "new" ? `${r.purpose}:${r.name}` : r.kind}`)).toEqual([
      "Grade 10 A:above:Grade 11 A", "Grade 10 A:repeat:Grade 10 A", "Form 1 East:above:Form 2 East", "Form 1 East:intake:Form 1 East",
    ]);
    const toMake = classesToMake(setup.rows, new Map());
    const out = await apiSetUpNextYear(T, 2027, newClassesFromProposals(toMake));
    expect(out.classesMade).toBe(4);
    const sent = api.callsTo(`POST ${P}/classes`).map((c) => c.body);
    expect(sent).toEqual([
      { academic_year_id: YEAR_27, name: "Grade 11 A", form_level: 11, education_level: "senior_school", pathway: "stem", stream: "A", room: "Lab 2", class_teacher_staff_id: null },
      { academic_year_id: YEAR_27, name: "Grade 10 A", form_level: 10, education_level: "senior_school", pathway: "stem", stream: "A", room: "Lab 2", class_teacher_staff_id: null },
      { academic_year_id: YEAR_27, name: "Form 2 East", form_level: 2, education_level: "secondary", pathway: null, stream: "East", room: "Hall 3", class_teacher_staff_id: null },
      { academic_year_id: YEAR_27, name: "Form 1 East", form_level: 1, education_level: "secondary", pathway: null, stream: "East", room: "Hall 3", class_teacher_staff_id: null },
    ]);
    // The source classes had class teachers; none was sent, and nothing but the year and the classes was written.
    expect(sent.every((b) => (b as { class_teacher_staff_id: unknown }).class_teacher_staff_id === null)).toBe(true);
    expect(posts()).toEqual(["/classes", "/classes", "/classes", "/classes"]);

    // Run again after they were made: nothing is left to propose, so nothing is sent.
    const again = await apiFetchNextYearSetup(T, [...levels]);
    expect(again.rows.some((r) => r.kind === "new")).toBe(false);
    expect(again.madeCount).toBe(4);
  });

  it("run again after a refusal part-way, proposes only the classes still missing (the intake class too)", async () => {
    const inYear27: unknown[] = [];
    let refuse = true;
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year(), year27()]),
      [`GET ${P}/classes`]: (call) => list("classes", call.query.get("academicYearId") === YEAR_27 ? inYear27 : [klass({ id: "e", name: "Form 1 East", form_level: 1, stream: "East" })]),
      [`POST ${P}/classes`]: (call) => {
        const b = call.body as Record<string, unknown>;
        if (b.name === "Form 1 East" && refuse) return refused("conflict", 409, "A class with that name exists");
        inYear27.push(klass({ id: `n${inYear27.length}`, academic_year_id: YEAR_27, name: b.name, form_level: b.form_level, education_level: b.education_level, pathway: b.pathway, stream: b.stream }));
        return { status: 201, body: { school_class: klass() } };
      },
    });
    const first = await apiFetchNextYearSetup(T, [...levels]);
    await expect(apiSetUpNextYear(T, 2027, newClassesFromProposals(classesToMake(first.rows, new Map())))).rejects.toThrow('1 of 2 classes were added. "Form 1 East" was not');
    refuse = false;
    const second = await apiFetchNextYearSetup(T, [...levels]);
    expect(second.rows.map((r) => `${r.kind}${r.kind === "new" ? `:${r.purpose}` : ""}`)).toEqual(["already", "new:intake"]);
    expect(await apiSetUpNextYear(T, 2027, newClassesFromProposals(classesToMake(second.rows, new Map())))).toMatchObject({ classesMade: 1 });
    expect((await apiFetchNextYearSetup(T, [...levels])).rows.some((r) => r.kind === "new")).toBe(false);
  });
});
