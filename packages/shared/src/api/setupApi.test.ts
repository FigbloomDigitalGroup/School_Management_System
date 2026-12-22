import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { isNotOnApiError, setupCapabilities } from "../capabilities";
import { PROMOTION_GRADUATE, PROMOTION_WITHDRAWN, describePromotionError, planPromotion, promotionCallInput } from "../promotion";
import {
  createClass, createClasses, createSubject, createSubjects, deleteClass, fetchClassSubjects, fetchClassesOverview, fetchSubjects, fetchTermSetup,
  sendInAppNotices, fetchPromotionRoster, pickableLevels, saveSchoolAccent, saveSchoolDetails, saveSchoolLevel, saveSchoolLogo, saveSchoolPaymentMethods, setClassRoom, setClassSubjectTeacher, setClassTeacher, startTerm,
  updateSubject, updateTerm,
} from "../schoolSetup";
import { archiveSubject, archiveTerm, fetchArchivedClasses, fetchArchivedSubjects, fetchCurrentYearTerms, restoreClass } from "../schoolSetup";
import { BASE, createFakeApi, type FakeApi, type FakeCall, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { userMessage } from "./errors";
import { forgetApiSchools } from "./sessionApi";
import { listApiSubjects } from "./setupApi";
import { apiSubjectNames, clearTeachingLookups } from "./teachingLookups";
import { apiFetchPromotionRosterRead, apiFetchPromotionTargets, apiMayTakeLearnersOffRoll, apiPromoteClass, classGroupFromApi, subjectFromApi, termFromApi, yearNumberOf } from "./setupApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const CURRENT_TERM = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OLD_YEAR = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NEXT_YEAR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const C3 = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
const C4 = "c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const S1 = "51515151-5151-4515-8515-515151515151";
const S2 = "52525252-5252-4525-8525-525252525252";
const TEACHER = "7e7e7e7e-7e7e-47e7-87e7-7e7e7e7e7e7e";
const TEACHER2 = "7f7f7f7f-7f7f-47f7-87f7-7f7f7f7f7f7f";

const stamp = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const year = (o: Record<string, unknown> = {}) => ({ id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o });
const term = (o: Record<string, unknown> = {}) => ({ id: CURRENT_TERM, tenantId: T, academic_year_id: YEAR, index: 2, label: "Term 2, 2026", starts_on: "2026-05-01", ends_on: "2026-08-01", is_current: true, ...stamp, ...o });
const feeItem = (n: number, o: Record<string, unknown> = {}) => ({ id: `f-${n}`, tenantId: T, term_id: CURRENT_TERM, name: `Fee ${n}`, amount_minor: 100_000, currency: "KES", applies_to: "all", form_level: null, active: true, archived_at: null, ...stamp, ...o });
const klass = (o: Record<string, unknown> = {}) => ({ id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 2 West", form_level: 2, education_level: "secondary", pathway: null, stream: "West", class_teacher_staff_id: TEACHER, room: null, active: true, archived_at: null, ...stamp, ...o });
const subject = (o: Record<string, unknown> = {}) => ({ id: S1, tenantId: T, code: "ENG", name: "English", education_level: null, min_form_level: null, max_form_level: null, is_core: true, active: true, archived_at: null, ...stamp, ...o });
const staff = (o: Record<string, unknown> = {}) => ({ id: TEACHER, tenantId: T, full_name: "Tabitha Teacher", staff_title: null, classification: "teacher", phone: null, email: null, userId: null, active: true, archived_at: null, ...stamp, ...o });
const assignment = (o: Record<string, unknown> = {}) => ({ id: "a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0", tenantId: T, staff_member_id: TEACHER, class_id: C1, subject_id: S1, active: true, archived_at: null, ...stamp, ...o });
const membership = (classId: string, n: number) => ({ id: `m-${classId}-${n}`, tenantId: T, learner_id: `l-${n}`, class_id: classId, academic_year_id: YEAR, active: true, archived_at: null, ...stamp });
const learner = (n: number) => ({ id: `l-${n}`, tenantId: T, admission_no: String(1000 + n), full_name: `Learner ${n}`, gender: "female", boarding: false, date_of_birth: null, active: true, archived_at: null, ...stamp });
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetApiSchools();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u" }));
  // Writes that name no school (a class's teacher, a subject's details) go to the school the tab is in.
  setApiActiveTenant(T);
  return api;
}

afterEach(() => { vi.unstubAllGlobals(); resetApiClient(); resetBackend(); });

const P = `/v1/tenants/${T}`;
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

describe("mapping", () => {
  it("shapes a class, reading a missing level as 8-4-4 and a missing year as the level's first", () => {
    expect(classGroupFromApi(klass() as never, T)).toEqual({ id: C1, tenant_id: T, name: "Form 2 West", level: "secondary", form_level: 2, pathway: null, stream: "West", class_teacher_id: TEACHER, room: null });
    expect(classGroupFromApi(klass({ education_level: null, form_level: null }) as never, T)).toMatchObject({ level: "secondary", form_level: 1 });
    expect(classGroupFromApi(klass({ education_level: "junior_secondary", form_level: null }) as never, T)).toMatchObject({ level: "junior_secondary", form_level: 7 });
  });

  it("carries a class's room, and none when it has none", () => {
    expect(classGroupFromApi(klass({ room: "Block C-2" }) as never, T).room).toBe("Block C-2");
    expect(classGroupFromApi(klass({ room: null }) as never, T).room).toBeNull();
    // A class read from an older answer that has no room at all is read as having none.
    const { room: _room, ...older } = klass();
    expect(classGroupFromApi(older as never, T).room).toBeNull();
  });

  it("shapes a term, naming its year by the calendar year it starts in", () => {
    const t = termFromApi(term() as never, year() as never, T);
    expect(t).toMatchObject({ name: "Term 2, 2026", year: 2026, index: 2, is_current: true, starts_on: "2026-05-01" });
    expect(termFromApi(term({ index: 4 }) as never, undefined, T).index).toBe(3);
    expect(yearNumberOf({ starts_on: "2026-09-01", label: "2026/27" })).toBe(2026);
    // The date decides; the label is only a fallback for a date that cannot be read.
    expect(yearNumberOf({ starts_on: "2026-09-01", label: "Academic 2027" })).toBe(2026);
    expect(yearNumberOf({ starts_on: "unknown", label: "FY 2027" })).toBe(2027);
    expect(yearNumberOf({ starts_on: "unknown", label: "no year" })).toBe(new Date().getFullYear());
  });

  it("shapes a subject with its level, year range and core flag", () => {
    expect(subjectFromApi(subject() as never, T)).toEqual({
      id: S1, tenant_id: T, name: "English", code: "ENG", is_core: true, level: null, min_form_level: null, max_form_level: null, learning_area_id: null,
    });
    expect(subjectFromApi(subject({ education_level: "junior_secondary", min_form_level: 7, max_form_level: 9, is_core: false }) as never, T)).toMatchObject({
      level: "junior_secondary", min_form_level: 7, max_form_level: 9, is_core: false, learning_area_id: null,
    });
  });

  it("carries the KICD learning area a subject is linked to, and null when it is not linked or the API does not say", () => {
    const area = "0a0a0a0a-1111-4111-8111-0a0a0a0a0a0a";
    expect(subjectFromApi(subject({ learning_area_id: area }) as never, T).learning_area_id).toBe(area);
    expect(subjectFromApi(subject({ learning_area_id: null }) as never, T).learning_area_id).toBeNull();
    // An API from before the field sends no key at all.
    expect(subjectFromApi(subject() as never, T).learning_area_id).toBeNull();
  });
});

describe("classes", () => {
  const overview = (extra: Record<string, FakeRoute> = {}) => ({
    [`GET ${P}/academic-years`]: list("academic_years", [year(), year({ id: OLD_YEAR, label: "2025", starts_on: "2025-01-01", is_current: false })]),
    [`GET ${P}/classes`]: list("classes", [klass(), klass({ id: C2, name: "Form 1 East", form_level: 1, stream: "East", class_teacher_staff_id: null })]),
    [`GET ${P}/staff`]: list("staff", [staff({ full_name: "Zed Teacher", id: TEACHER2 }), staff(), staff({ id: "x", full_name: "Driver Dan", classification: "driver" })]),
    [`GET ${P}/subjects`]: list("subjects", [subject({ id: S2, name: "Biology", code: "BIO" }), subject(), subject({ id: "gone", name: "Old", active: false })]),
    [`GET ${P}/class-memberships`]: list("memberships", [membership(C1, 1), membership(C1, 2), membership(C2, 3), membership("some-old-class", 4)]),
    [`GET ${P}/learners`]: list("learners", [learner(1), learner(2), learner(3), learner(4)]),
    ...extra,
  });

  it("gives the current year's classes in year order, the teachers, the subjects and the counts", async () => {
    boot(overview());
    const o = await fetchClassesOverview(T);
    expect(o.classes.map((c) => c.name)).toEqual(["Form 1 East", "Form 2 West"]);
    expect(o.teachers).toEqual([{ id: TEACHER, full_name: "Tabitha Teacher" }, { id: TEACHER2, full_name: "Zed Teacher" }]);
    expect(o.subjects).toEqual([{ id: S2, name: "Biology" }, { id: S1, name: "English" }]);
    expect([...o.studentCountByClass]).toEqual([[C1, 2], [C2, 1]]);
    const q = api.callsTo(`GET ${P}/classes`)[0]!.query;
    expect(q.get("academicYearId")).toBe(YEAR);
    expect(q.get("active")).toBe("true");
  });

  it("does not count the class membership of an archived learner (the API leaves it active)", async () => {
    // Learner 2 is archived: no longer in the active list, but their membership of C1 is still active.
    boot(overview({ [`GET ${P}/learners`]: list("learners", [learner(1), learner(3), learner(4)]) }));
    const o = await fetchClassesOverview(T);
    expect([...o.studentCountByClass]).toEqual([[C1, 1], [C2, 1]]);
    expect(api.callsTo(`GET ${P}/learners`)[0]!.query.get("active")).toBe("true");
  });

  it("counts every membership, and does not fail, for a person who may not read learners", async () => {
    boot(overview({ [`GET ${P}/learners`]: refused("forbidden", 403) }));
    const o = await fetchClassesOverview(T);
    expect([...o.studentCountByClass]).toEqual([[C1, 2], [C2, 1]]);
  });

  it("fails on any other error reading learners", async () => {
    boot(overview({ [`GET ${P}/learners`]: refused("internal_error", 500) }));
    await expect(fetchClassesOverview(T)).rejects.toMatchObject({ code: "internal_error" });
  });

  it("asks for every class when no year is current yet", async () => {
    boot(overview({ [`GET ${P}/academic-years`]: list("academic_years", []) }));
    await fetchClassesOverview(T);
    expect(api.callsTo(`GET ${P}/classes`)[0]!.query.has("academicYearId")).toBe(false);
  });

  it("follows the pages of a long list", async () => {
    boot(overview({
      [`GET ${P}/classes`]: (c: FakeCall) => (c.query.get("cursor") ? list("classes", [klass({ id: C2, name: "Form 3 South", form_level: 3 })]) : list("classes", [klass()], "p2")),
    }));
    expect((await fetchClassesOverview(T)).classes).toHaveLength(2);
  });

  it("shows teachers as none, not an error, for a person who may not read the staff list", async () => {
    boot(overview({ [`GET ${P}/staff`]: refused("forbidden", 403) }));
    expect((await fetchClassesOverview(T)).teachers).toEqual([]);
  });

  it("fails on any other error", async () => {
    boot(overview({ [`GET ${P}/classes`]: refused("internal_error", 500) }));
    await expect(fetchClassesOverview(T)).rejects.toMatchObject({ code: "internal_error" });
  });

  const newClass = { name: "Form 3 North", level: "secondary" as const, formLevel: 3, pathway: null, stream: "North", room: "R4", classTeacherId: TEACHER };

  it("makes a class in the current year, with its room", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year()]), [`POST ${P}/classes`]: { status: 201, body: { school_class: klass() } } });
    await createClass(T, newClass);
    expect(api.callsTo(`POST ${P}/classes`)[0]!.body).toEqual({
      academic_year_id: YEAR, name: "Form 3 North", form_level: 3, education_level: "secondary", pathway: null, stream: "North", class_teacher_staff_id: TEACHER, room: "R4",
    });
  });

  it("shows each class's room in the overview", async () => {
    boot(overview({ [`GET ${P}/classes`]: list("classes", [klass({ room: "Block C-2" }), klass({ id: C2, name: "Form 1 East", form_level: 1, room: null })]) }));
    expect((await fetchClassesOverview(T)).classes.map((c) => [c.name, c.room])).toEqual([["Form 1 East", null], ["Form 2 West", "Block C-2"]]);
  });

  describe("changing a class", () => {
    const patch = `PATCH ${P}/classes/${C1}`;

    it("gives a class another teacher, or takes the teacher off with null, as the school in the tab", async () => {
      boot({ [patch]: { body: { school_class: klass({ class_teacher_staff_id: TEACHER2 }) } } });
      await setClassTeacher(C1, TEACHER2);
      await setClassTeacher(C1, null);
      const [a, b] = api.callsTo(patch);
      expect(a!.body).toEqual({ class_teacher_staff_id: TEACHER2 });
      expect(b!.body).toEqual({ class_teacher_staff_id: null });
      expect(a!.headers["x-tenant-id"]).toBe(T);
    });

    it("says so, in the API's words, when the new teacher is not an active member of staff", async () => {
      boot({ [patch]: refused("validation_error", 400, "class_teacher_staff_id must be an active staff member in this school") });
      const err = await setClassTeacher(C1, TEACHER2).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 400, code: "validation_error" });
      expect(userMessage(err)).toBe("class_teacher_staff_id must be an active staff member in this school");
    });

    it("refuses a class that was archived meanwhile, in the API's words", async () => {
      boot({ [patch]: refused("validation_error", 400, "Archived classes cannot be updated") });
      expect(userMessage(await setClassTeacher(C1, TEACHER).then(() => null, (e: unknown) => e))).toBe("Archived classes cannot be updated");
    });

    it("sets a class's room, trimmed, and clears it when blank", async () => {
      boot({ [patch]: { body: { school_class: klass({ room: "Block C-2" }) } } });
      await setClassRoom(C1, "  Block C-2 ");
      await setClassRoom(C1, "   ");
      await setClassRoom(C1, null);
      expect(api.callsTo(patch).map((c) => c.body)).toEqual([{ room: "Block C-2" }, { room: null }, { room: null }]);
    });

    it("needs a school: with none in the tab it asks nothing", async () => {
      boot({ [patch]: { body: { school_class: klass() } } });
      setApiActiveTenant(null);
      await expect(setClassTeacher(C1, TEACHER)).rejects.toThrow("No active school selected.");
      expect(api.calls).toHaveLength(0);
    });
  });

  describe("archiving a class (what the screens call deleting)", () => {
    const archive = `POST ${P}/classes/${C1}/archive`;

    it("archives it: one POST to the archive route, nothing deleted", async () => {
      boot({ [archive]: { body: { school_class: klass({ active: false, archived_at: "2026-02-01T00:00:00Z" }) } } });
      await deleteClass(C1);
      expect(api.calls.map((c) => `${c.method} ${c.path.replace(P, "")}`)).toEqual([`POST /classes/${C1}/archive`]);
      expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
    });

    it("is refused with 409 while an active learner is in the class, and the person is told how many and what to do", async () => {
      boot({ [archive]: refused("conflict", 409, "The class still has 2 learners. Move them to another class first.") });
      const err = await deleteClass(C1).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 409, code: "conflict" });
      expect(userMessage(err)).toBe("The class still has 2 learners. Move them to another class first.");
    });

    it("says it plainly for a class with one learner", async () => {
      boot({ [archive]: refused("conflict", 409, "The class still has 1 learner. Move them to another class first.") });
      expect(userMessage(await deleteClass(C1).then(() => null, (e: unknown) => e))).toBe("The class still has 1 learner. Move them to another class first.");
    });

    it("answers a class that is already archived with the API's 400", async () => {
      boot({ [archive]: refused("validation_error", 400, "Class is already archived") });
      expect(userMessage(await deleteClass(C1).then(() => null, (e: unknown) => e))).toBe("Class is already archived");
    });

    it("tells a person without the Academics area why, and does not retry", async () => {
      boot({ [archive]: refused("forbidden", 403, "Missing permission: resource.academics.write") });
      const err = await deleteClass(C1).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 403 });
      expect(api.callsTo(archive)).toHaveLength(1);
    });
  });

  it("says what to do first when there is no current year", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year({ is_current: false })]) });
    await expect(createClass(T, newClass)).rejects.toThrow(/Start a term under School settings/);
    expect(api.callsTo(`POST ${P}/classes`)).toHaveLength(0);
  });

  it("makes several one by one, and says how far it got when one is refused", async () => {
    let n = 0;
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`POST ${P}/classes`]: () => (++n === 3 ? refused("conflict", 409, "A class with that name exists") : { status: 201, body: { school_class: klass() } }),
    });
    const three = ["A", "B", "C", "D"].map((name) => ({ ...newClass, name }));
    await expect(createClasses(T, three)).rejects.toThrow('2 of 4 classes were added. "C" was not: A class with that name exists');
    expect(api.callsTo(`POST ${P}/classes`)).toHaveLength(3);
  });

  it("passes the API's own error on when the first one is refused", async () => {
    boot({ [`GET ${P}/academic-years`]: list("academic_years", [year()]), [`POST ${P}/classes`]: refused("conflict", 409, "Taken") });
    await expect(createClasses(T, [newClass, newClass])).rejects.toMatchObject({ code: "conflict", message: "Taken" });
  });
});

describe("the term and the school's details", () => {
  const setup = (extra: Record<string, FakeRoute> = {}) => ({
    [`GET ${P}/academic-years`]: list("academic_years", [year()]),
    [`GET ${P}/academic-terms`]: list("terms", [term(), term({ id: "t1", index: 1, label: "Term 1, 2026", is_current: false })]),
    [`GET ${P}/classes`]: list("classes", [klass(), klass({ id: C2, name: "Form 1 East", form_level: 1, academic_year_id: OLD_YEAR })]),
    [`GET ${P}/subjects`]: list("subjects", [subject(), subject({ id: S2, name: "Maths", code: "MATH" })]),
    [`GET ${P}/staff`]: list("staff", [staff()]),
    [`GET ${P}/class-memberships`]: list("memberships", [membership(C1, 1), membership(C1, 2), membership(C2, 3)]),
    [`GET ${P}/learners`]: list("learners", [learner(1), learner(2), learner(3)]),
    [`GET ${P}/finance/fee-items`]: list("fee_items", [feeItem(1), feeItem(2), feeItem(3)]),
    ...extra,
  });

  it("reads the checklist's figures for the current term and year", async () => {
    boot(setup());
    const d = await fetchTermSetup(T);
    expect(d.term).toMatchObject({ name: "Term 2, 2026", year: 2026, index: 2 });
    expect(d.classes.map((c) => c.name)).toEqual(["Form 2 West"]);
    expect(d.subjectsCount).toBe(2);
    expect(d.activeStudents).toBe(2);
    expect(d.feeItemsCount).toBe(3);
    expect(d.teacherOptions).toEqual([{ id: TEACHER, full_name: "Tabitha Teacher" }]);
  });

  it("counts only active learners as enrolled in the current year", async () => {
    boot(setup({ [`GET ${P}/learners`]: list("learners", [learner(2), learner(3)]) }));
    expect((await fetchTermSetup(T)).activeStudents).toBe(1);
  });

  it("has no term when none is current", async () => {
    boot(setup({ [`GET ${P}/academic-terms`]: list("terms", [term({ is_current: false })]) }));
    expect((await fetchTermSetup(T)).term).toBeNull();
  });

  describe("the fee structure step's count of fee items", () => {
    const feeCalls = () => api.callsTo(`GET ${P}/finance/fee-items`);

    it("counts the current term's active fee items, asking for that term only", async () => {
      boot(setup());
      expect((await fetchTermSetup(T)).feeItemsCount).toBe(3);
      expect(feeCalls()).toHaveLength(1);
      expect(feeCalls()[0]!.query.get("termId")).toBe(CURRENT_TERM);
      expect(feeCalls()[0]!.query.get("active")).toBe("true");
      expect(feeCalls()[0]!.query.get("limit")).toBe("200");
    });

    it("is 0 for a term with no fee items", async () => {
      boot(setup({ [`GET ${P}/finance/fee-items`]: list("fee_items", []) }));
      expect((await fetchTermSetup(T)).feeItemsCount).toBe(0);
    });

    it("follows the pages to the end, so a long fee structure is counted whole", async () => {
      boot(setup({
        [`GET ${P}/finance/fee-items`]: (call) => (call.query.get("cursor") === "p2"
          ? list("fee_items", [feeItem(4), feeItem(5)])
          : list("fee_items", [feeItem(1), feeItem(2), feeItem(3)], "p2")),
      }));
      expect((await fetchTermSetup(T)).feeItemsCount).toBe(5);
      expect(feeCalls().map((c) => c.query.get("cursor"))).toEqual([null, "p2"]);
    });

    it("asks nothing and counts 0 when the school has no current term", async () => {
      boot(setup({ [`GET ${P}/academic-terms`]: list("terms", [term({ is_current: false })]) }));
      expect((await fetchTermSetup(T)).feeItemsCount).toBe(0);
      expect(feeCalls()).toHaveLength(0);
    });

    it("is null, not 0, when the person may not read fee items, and the rest of the checklist still loads", async () => {
      boot(setup({ [`GET ${P}/finance/fee-items`]: refused("forbidden", 403, "You do not have permission") }));
      const d = await fetchTermSetup(T);
      expect(d.feeItemsCount).toBeNull();
      expect(d.subjectsCount).toBe(2);
      expect(d.term).toMatchObject({ name: "Term 2, 2026" });
    });

    it("raises any other failure, as the other lists do, rather than showing it as 0", async () => {
      boot(setup({ [`GET ${P}/finance/fee-items`]: refused("internal_error", 500, "boom") }));
      await expect(fetchTermSetup(T)).rejects.toMatchObject({ code: "internal_error" });
    });
  });

  it("starts a term in a year that does not exist yet: makes the year, sets it current, makes the term, sets it current", async () => {
    const NEW_YEAR = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year({ is_current: true })]),
      [`POST ${P}/academic-years`]: { status: 201, body: { academic_year: year({ id: NEW_YEAR, label: "2027", starts_on: "2027-01-01", ends_on: "2027-12-31", is_current: false }) } },
      [`POST ${P}/academic-years/${NEW_YEAR}/set-current`]: { body: { academic_year: year({ id: NEW_YEAR }) } },
      [`GET ${P}/academic-terms`]: list("terms", []),
      [`POST ${P}/academic-terms`]: { status: 201, body: { term: term({ id: "new-term", academic_year_id: NEW_YEAR, index: 1, is_current: false }) } },
      [`POST ${P}/academic-terms/new-term/set-current`]: { body: { term: term({ id: "new-term" }) } },
    });
    await startTerm({ tenantId: T, year: 2027, index: 1, startsOn: "2027-01-10", endsOn: "2027-04-02" });
    expect(api.callsTo(`POST ${P}/academic-years`)[0]!.body).toEqual({ label: "2027", starts_on: "2027-01-01", ends_on: "2027-12-31" });
    expect(api.callsTo(`POST ${P}/academic-terms`)[0]!.body).toEqual({ academic_year_id: NEW_YEAR, index: 1, label: "Term 1, 2027", starts_on: "2027-01-10", ends_on: "2027-04-02" });
    expect(api.calls.map((c) => `${c.method} ${c.path.replace(P, "")}`).filter((c) => c.startsWith("POST"))).toEqual([
      "POST /academic-years", `POST /academic-years/${NEW_YEAR}/set-current`, "POST /academic-terms", "POST /academic-terms/new-term/set-current",
    ]);
  });

  it("reuses the year and the term when they exist, and sets nothing current that already is", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/academic-terms`]: list("terms", [term()]),
    });
    await startTerm({ tenantId: T, year: 2026, index: 2, startsOn: "2026-05-01", endsOn: "2026-08-01" });
    expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("makes a term current in a year that is already there", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/academic-terms`]: list("terms", [term({ index: 1, is_current: false, id: "t1" })]),
      [`POST ${P}/academic-terms/t1/set-current`]: { body: { term: term({ id: "t1" }) } },
    });
    await startTerm({ tenantId: T, year: 2026, index: 1, startsOn: "2026-01-10", endsOn: "2026-04-02" });
    expect(api.callsTo(`POST ${P}/academic-terms/t1/set-current`)).toHaveLength(1);
    expect(api.callsTo(`POST ${P}/academic-terms`)).toHaveLength(0);
  });

  it("stops where the API refuses a term, and says why", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/academic-terms`]: list("terms", []),
      [`POST ${P}/academic-terms`]: refused("validation_error", 400, "The term must fall inside its year"),
    });
    await expect(startTerm({ tenantId: T, year: 2026, index: 3, startsOn: "2026-12-20", endsOn: "2027-01-20" })).rejects.toMatchObject({ message: "The term must fall inside its year" });
  });

  it("updates a term's label and dates via PATCH", async () => {
    boot({
      [`PATCH ${P}/academic-terms/${CURRENT_TERM}`]: {
        body: { term: term({ label: "Term 2 (Revised)", starts_on: "2026-05-04", ends_on: "2026-08-07" }) },
      },
    });
    const updated = await updateTerm({ tenantId: T, termId: CURRENT_TERM, label: "  Term 2 (Revised) ", startsOn: "2026-05-04", endsOn: "2026-08-07" });
    expect(api.callsTo(`PATCH ${P}/academic-terms/${CURRENT_TERM}`)[0]!.body).toEqual({
      label: "Term 2 (Revised)",
      starts_on: "2026-05-04",
      ends_on: "2026-08-07",
    });
    expect(updated).toMatchObject({ id: CURRENT_TERM, name: "Term 2 (Revised)", starts_on: "2026-05-04", ends_on: "2026-08-07" });
  });

  it("saves the school's details, sending a blank county or registration as none", async () => {
    boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
    await saveSchoolDetails(T, { name: "  Alliance High ", county: " ", moeRegistration: "" });
    await saveSchoolDetails(T, { name: "Alliance High", county: "Kiambu", moeRegistration: "MOE-1" });
    const [a, b] = api.callsTo(`PATCH ${P}/school-profile`);
    expect(a!.body).toEqual({ name: "Alliance High", county: null, moe_registration: null });
    expect(b!.body).toEqual({ name: "Alliance High", county: "Kiambu", moe_registration: "MOE-1" });
  });

  it("saves the accent", async () => {
    boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
    await saveSchoolAccent(T, "#112233");
    expect(api.callsTo(`PATCH ${P}/school-profile`)[0]!.body).toEqual({ accent: "#112233" });
  });

  describe("the school's type", () => {
    it("saves primary, secondary or combined as the profile's level, and nothing else with it", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
      await saveSchoolLevel(T, "primary");
      await saveSchoolLevel(T, "combined");
      const [a, b] = api.callsTo(`PATCH ${P}/school-profile`);
      expect(a!.body).toEqual({ level: "primary" });
      expect(b!.body).toEqual({ level: "combined" });
    });

    it("refuses any other word before sending anything (the API would store it, and it would read back as not set)", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
      await expect(saveSchoolLevel(T, "Primary" as never)).rejects.toThrow("Choose primary, secondary or combined.");
      await expect(saveSchoolLevel(T, "" as never)).rejects.toThrow("Choose primary, secondary or combined.");
      expect(api.calls).toHaveLength(0);
    });

    it("passes the API's refusal on (only someone who may write the school profile can)", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { status: 403, body: { error: { code: "forbidden", message: "Forbidden" } } } });
      await expect(saveSchoolLevel(T, "primary")).rejects.toMatchObject({ code: "forbidden" });
    });

    it("is offered", () => {
      boot({});
      expect(setupCapabilities().schoolLevel).toBe(true);
    });
  });

  describe("how the school asks to be paid (W2.20)", () => {
    it("sends all four values trimmed, and a blank as none (which clears it)", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
      await saveSchoolPaymentMethods(T, { paybill: " 522522 ", till: "", bankDetails: "  Equity Bank, Acc 0123\nBranch: Kiambu ", notes: "   " });
      await saveSchoolPaymentMethods(T, { paybill: "", till: "123456", bankDetails: "", notes: "Use the admission number" });
      const [a, b] = api.callsTo(`PATCH ${P}/school-profile`);
      expect(a!.body).toEqual({ payment_paybill: "522522", payment_till: null, payment_bank_details: "Equity Bank, Acc 0123\nBranch: Kiambu", payment_notes: null });
      expect(b!.body).toEqual({ payment_paybill: null, payment_till: "123456", payment_bank_details: null, payment_notes: "Use the admission number" });
    });

    it("sends the paybill's account number when it is given, trimmed, and a blank as none; leaves it out when the caller does not pass it (so the API keeps it)", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
      await saveSchoolPaymentMethods(T, { paybill: "522522", paybillAccount: "  SCHOOL-FEES ", till: "", bankDetails: "", notes: "" });
      await saveSchoolPaymentMethods(T, { paybill: "522522", paybillAccount: "   ", till: "", bankDetails: "", notes: "" });
      await saveSchoolPaymentMethods(T, { paybill: "", paybillAccount: "", till: "", bankDetails: "", notes: "" });
      await saveSchoolPaymentMethods(T, { paybill: "522522", till: "", bankDetails: "", notes: "" });
      const [given, blank, nothing, left] = api.callsTo(`PATCH ${P}/school-profile`);
      expect(given!.body).toEqual({ payment_paybill: "522522", payment_paybill_account: "SCHOOL-FEES", payment_till: null, payment_bank_details: null, payment_notes: null });
      expect(blank!.body).toEqual({ payment_paybill: "522522", payment_paybill_account: null, payment_till: null, payment_bank_details: null, payment_notes: null });
      expect(nothing!.body).toEqual({ payment_paybill: null, payment_paybill_account: null, payment_till: null, payment_bank_details: null, payment_notes: null });
      // No `paybillAccount` at all (a caller from before migration 181): the key is not sent, so nothing is cleared by it.
      expect(left!.body).toEqual({ payment_paybill: "522522", payment_till: null, payment_bank_details: null, payment_notes: null });
      expect(left!.body).not.toHaveProperty("payment_paybill_account");
    });

    it("says in words what is wrong with the account number before sending anything: too long, a control character, or no paybill beside it", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
      const withBill = { paybill: "522522", till: "", bankDetails: "", notes: "" };
      await expect(saveSchoolPaymentMethods(T, { ...withBill, paybillAccount: "a".repeat(41) })).rejects.toThrow("Keep the account number to 40 characters or fewer.");
      await expect(saveSchoolPaymentMethods(T, { ...withBill, paybillAccount: "ACC\nOUNT" })).rejects.toThrow("The account number cannot have line breaks");
      await expect(saveSchoolPaymentMethods(T, { ...withBill, paybillAccount: "ACC\tOUNT" })).rejects.toThrow("The account number cannot have line breaks");
      await expect(saveSchoolPaymentMethods(T, { ...withBill, paybill: "", paybillAccount: "ACCOUNT-1" })).rejects.toThrow("Add the paybill number first");
      await expect(saveSchoolPaymentMethods(T, { ...withBill, paybill: "   ", paybillAccount: "ACCOUNT-1" })).rejects.toThrow("Add the paybill number first");
      expect(api.calls).toHaveLength(0);
      // 40 characters is allowed, and so is letters, digits, spaces and punctuation.
      await saveSchoolPaymentMethods(T, { ...withBill, paybillAccount: "d".repeat(40) });
      await saveSchoolPaymentMethods(T, { ...withBill, paybillAccount: "0012-AB/c_9 #2" });
      expect(api.callsTo(`PATCH ${P}/school-profile`)).toHaveLength(2);
    });

    it("says in words what is wrong with a number or a text before sending anything", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { body: { schoolProfile: {} } } });
      const blank = { paybill: "", till: "", bankDetails: "", notes: "" };
      await expect(saveSchoolPaymentMethods(T, { ...blank, paybill: "5225" })).rejects.toThrow("The paybill number is 5 to 7 digits");
      await expect(saveSchoolPaymentMethods(T, { ...blank, paybill: "522 522" })).rejects.toThrow("The paybill number is 5 to 7 digits");
      await expect(saveSchoolPaymentMethods(T, { ...blank, paybill: "12345678" })).rejects.toThrow("The paybill number is 5 to 7 digits");
      await expect(saveSchoolPaymentMethods(T, { ...blank, till: "abc123" })).rejects.toThrow("The till number is 5 to 7 digits");
      await expect(saveSchoolPaymentMethods(T, { ...blank, bankDetails: "x".repeat(501) })).rejects.toThrow("Keep the bank details to 500 characters or fewer.");
      await expect(saveSchoolPaymentMethods(T, { ...blank, notes: "x".repeat(501) })).rejects.toThrow("Keep the note to 500 characters or fewer.");
      expect(api.calls).toHaveLength(0);
      // The limits themselves are allowed.
      await saveSchoolPaymentMethods(T, { paybill: "12345", till: "1234567", bankDetails: "x".repeat(500), notes: "y".repeat(500) });
      expect(api.callsTo(`PATCH ${P}/school-profile`)).toHaveLength(1);
    });

    it("passes the API's refusal on (only a school administrator may change it)", async () => {
      boot({ [`PATCH ${P}/school-profile`]: { status: 403, body: { error: { code: "forbidden", message: "Only a school administrator can change how the school asks to be paid" } } } });
      await expect(saveSchoolPaymentMethods(T, { paybill: "522522", till: "", bankDetails: "", notes: "" })).rejects.toMatchObject({ code: "forbidden" });
    });
  });
});

describe("subjects and who teaches them", () => {
  it("lists the active subjects by name as the screens expect them, with their level, years and core flag", async () => {
    boot({
      [`GET ${P}/subjects`]: list("subjects", [
        subject({ id: S2, name: "Biology", code: "BIO", education_level: "junior_secondary", min_form_level: 7, max_form_level: 9, is_core: false }),
        subject(),
        subject({ id: "g", name: "Old", active: false }),
      ]),
    });
    const s = await fetchSubjects(T);
    expect(s.map((x) => x.name)).toEqual(["Biology", "English"]);
    expect(s[0]).toMatchObject({ code: "BIO", level: "junior_secondary", min_form_level: 7, max_form_level: 9, is_core: false });
    expect(s[1]).toMatchObject({ code: "ENG", level: null, min_form_level: null, max_form_level: null, is_core: true });
  });

  it("adds a subject with its level, years and core flag", async () => {
    boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } } });
    await createSubject(T, { name: "English", code: "ENG", isCore: false, level: "secondary", minFormLevel: 1, maxFormLevel: 4 });
    expect(api.callsTo(`POST ${P}/subjects`)[0]!.body).toEqual({ code: "ENG", name: "English", is_core: false, education_level: "secondary", min_form_level: 1, max_form_level: 4 });
  });

  it("leaves the level out when none is given, so the API's own default applies, and sends a null level as any level", async () => {
    boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } } });
    await createSubject(T, { name: "History", code: "HIS", isCore: true, minFormLevel: null, maxFormLevel: null });
    await createSubject(T, { name: "Art", code: "ART", isCore: true, level: null, minFormLevel: null, maxFormLevel: 4 });
    const [a, b] = api.callsTo(`POST ${P}/subjects`);
    expect(a!.body).toEqual({ code: "HIS", name: "History", is_core: true, min_form_level: null, max_form_level: null });
    expect(b!.body).toEqual({ code: "ART", name: "Art", is_core: true, education_level: null, min_form_level: null, max_form_level: 4 });
  });

  describe("a subject added from a learning area", () => {
    const AREA = "a0000001-1111-4111-8111-111111111111";
    const link = `PUT ${P}/subjects/${S1}/learning-area`;
    const maths = { name: "Maths", code: "MAT", isCore: true, minFormLevel: null, maxFormLevel: null, learningAreaId: AREA };

    it("makes the subject, without the link in its body, then links it to the learning area", async () => {
      boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } }, [link]: { body: { subject: { id: S1, learning_area_id: AREA } } } });
      await createSubject(T, maths);
      expect(api.callsTo(`POST ${P}/subjects`)[0]!.body).toEqual({ code: "MAT", name: "Maths", is_core: true, min_form_level: null, max_form_level: null });
      expect(api.callsTo(link).map((c) => c.body)).toEqual([{ learning_area_id: AREA }]);
    });

    it("does not call the link route for a subject made without a learning area", async () => {
      boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } } });
      await createSubject(T, { ...maths, learningAreaId: undefined });
      expect(api.callsTo(link)).toHaveLength(0);
    });

    it("says the subject was made when only its link is refused, so the person links it on the Subjects page", async () => {
      boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } }, [link]: refused("not_found", 404, "Learning area not found in this school") });
      await expect(createSubject(T, maths)).rejects.toThrow(/Maths was added, but linking it to its learning area did not work \(Learning area not found in this school\)\. Choose its learning area on the Subjects page/);
    });

    it("counts a subject whose link was refused as made when several are added", async () => {
      boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } }, [link]: refused("not_found", 404, "gone") });
      await expect(createSubjects(T, [maths, { ...maths, name: "Eng", code: "ENG" }])).rejects.toThrow(/^1 of 2 subjects were added\. Maths was added, but linking/);
      expect(api.callsTo(`POST ${P}/subjects`)).toHaveLength(1);
    });
  });

  it("adds several one by one and says how far it got", async () => {
    let n = 0;
    boot({ [`POST ${P}/subjects`]: () => (++n === 2 ? refused("conflict", 409, "That code is taken") : { status: 201, body: { subject: subject() } }) });
    await expect(createSubjects(T, [{ name: "A", code: "A", isCore: true, minFormLevel: null, maxFormLevel: null }, { name: "B", code: "B", isCore: true, minFormLevel: null, maxFormLevel: null }, { name: "C", code: "C", isCore: true, minFormLevel: null, maxFormLevel: null }]))
      .rejects.toThrow('1 of 3 subjects were added. "B" was not: That code is taken');
  });

  it("sends each bulk-added subject's years", async () => {
    boot({ [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } } });
    await createSubjects(T, [{ name: "Computer Studies", code: "COMP", isCore: true, minFormLevel: 1, maxFormLevel: 2 }]);
    expect(api.callsTo(`POST ${P}/subjects`)[0]!.body).toEqual({ code: "COMP", name: "Computer Studies", is_core: true, min_form_level: 1, max_form_level: 2 });
  });

  describe("changing a subject", () => {
    const patch = `PATCH ${P}/subjects/${S1}`;

    it("sends the code, name, years, and the level and core flag when they are given, as the school in the tab", async () => {
      boot({ [patch]: { body: { subject: subject({ name: "English Language" }) } } });
      await updateSubject(S1, { name: "English Language", code: "ENG", minFormLevel: 7, maxFormLevel: 9, level: "junior_secondary", isCore: false });
      const call = api.callsTo(patch)[0]!;
      expect(call.body).toEqual({ name: "English Language", code: "ENG", min_form_level: 7, max_form_level: 9, education_level: "junior_secondary", is_core: false });
      expect(call.headers["x-tenant-id"]).toBe(T);
    });

    it("leaves the level and the core flag alone when they are not given, and clears the years with null", async () => {
      boot({ [patch]: { body: { subject: subject() } } });
      await updateSubject(S1, { name: "English", code: "ENG", minFormLevel: null, maxFormLevel: null });
      expect(api.callsTo(patch)[0]!.body).toEqual({ name: "English", code: "ENG", min_form_level: null, max_form_level: null });
    });

    it("sends a null level as any level", async () => {
      boot({ [patch]: { body: { subject: subject() } } });
      await updateSubject(S1, { name: "English", code: "ENG", minFormLevel: null, maxFormLevel: null, level: null });
      expect(api.callsTo(patch)[0]!.body).toMatchObject({ education_level: null });
    });

    it("says that another subject has the code, in the API's words (409)", async () => {
      boot({ [patch]: refused("conflict", 409, "A subject with this code already exists") });
      const err = await updateSubject(S1, { name: "English", code: "MAT", minFormLevel: null, maxFormLevel: null }).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 409, code: "conflict" });
      expect(userMessage(err)).toBe("A subject with this code already exists");
    });

    it("says that years outside the level do not fit (400)", async () => {
      boot({ [patch]: refused("validation_error", 400, "min_form_level must be between 7 and 9 for junior_secondary") });
      const err = await updateSubject(S1, { name: "English", code: "ENG", minFormLevel: 1, maxFormLevel: 2, level: "junior_secondary" }).then(() => null, (e: unknown) => e);
      expect(userMessage(err)).toBe("min_form_level must be between 7 and 9 for junior_secondary");
    });

    it("says that an archived subject cannot be changed (400)", async () => {
      boot({ [patch]: refused("validation_error", 400, "Archived subjects cannot be updated") });
      expect(userMessage(await updateSubject(S1, { name: "English", code: "ENG", minFormLevel: null, maxFormLevel: null }).then(() => null, (e: unknown) => e))).toBe("Archived subjects cannot be updated");
    });
  });

  const classSubjects = (assignments: unknown[], subjects: unknown[] = [subject({ id: S2, name: "Biology", code: "BIO" }), subject()]) => ({
    [`GET ${P}/subjects`]: list("subjects", subjects),
    [`GET ${P}/teaching-assignments`]: list("assignments", assignments),
  });

  it("lists every subject with who teaches it in the class, and marks no teacher as qualified", async () => {
    boot(classSubjects([assignment()]));
    const r = await fetchClassSubjects(T, C1, "secondary", 2);
    expect(r.rows.map((x) => [x.subject.name, x.teacherId])).toEqual([["Biology", null], ["English", TEACHER]]);
    expect(r.qualifiedTeacherIdsBySubject.size).toBe(0);
    expect(api.callsTo(`GET ${P}/teaching-assignments`)[0]!.query.get("classId")).toBe(C1);
  });

  it("leaves out a subject whose level or years exclude the class, as the Subjects screen promises", async () => {
    boot(classSubjects([], [
      subject({ id: S2, name: "Biology", code: "BIO", education_level: "secondary", min_form_level: 3, max_form_level: 4 }),
      subject({ id: "s3", name: "Computer Studies", code: "COM", education_level: "secondary", min_form_level: 1, max_form_level: 2 }),
      subject({ id: "s4", name: "Grade 7 Science", code: "SCI", education_level: "junior_secondary", min_form_level: 7, max_form_level: 9 }),
      subject(),
    ]));
    const r = await fetchClassSubjects(T, C1, "secondary", 2);
    expect(r.rows.map((x) => x.subject.name)).toEqual(["Computer Studies", "English"]);
  });

  it("keeps an out-of-range subject in the list when it already has a teacher there, so the teacher can still be changed or cleared", async () => {
    boot(classSubjects([assignment({ subject_id: S2 })], [subject({ id: S2, name: "Biology", code: "BIO", education_level: "secondary", min_form_level: 3, max_form_level: 4 }), subject()]));
    const r = await fetchClassSubjects(T, C1, "secondary", 2);
    expect(r.rows.map((x) => [x.subject.name, x.teacherId])).toEqual([["Biology", TEACHER], ["English", null]]);
  });

  describe("naming, changing and clearing a subject's teacher in a class", () => {
    const AID = "a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0";

    it("names a teacher for a subject nobody teaches yet", async () => {
      boot({ ...classSubjects([]), [`POST ${P}/teaching-assignments`]: { status: 201, body: { assignment: assignment() } } });
      await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: TEACHER });
      expect(api.callsTo(`POST ${P}/teaching-assignments`)[0]!.body).toEqual({ staff_member_id: TEACHER, class_id: C1, subject_id: S1 });
    });

    it("gives the class's subject another teacher by changing the same assignment, not making a second", async () => {
      boot({ ...classSubjects([assignment()]), [`PATCH ${P}/teaching-assignments/${AID}`]: { body: { assignment: assignment({ staff_member_id: TEACHER2 }) } } });
      await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: TEACHER2 });
      expect(api.callsTo(`PATCH ${P}/teaching-assignments/${AID}`)[0]!.body).toEqual({ staff_member_id: TEACHER2 });
      expect(api.callsTo(`POST ${P}/teaching-assignments`)).toHaveLength(0);
      expect(api.callsTo(`POST ${P}/teaching-assignments/${AID}/archive`)).toHaveLength(0);
    });

    it("clears the teacher by archiving the assignment", async () => {
      boot({ ...classSubjects([assignment()]), [`POST ${P}/teaching-assignments/${AID}/archive`]: { body: { assignment: assignment({ active: false }) } } });
      await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: null });
      expect(api.callsTo(`POST ${P}/teaching-assignments/${AID}/archive`)).toHaveLength(1);
      expect(api.callsTo(`PATCH ${P}/teaching-assignments/${AID}`)).toHaveLength(0);
    });

    it("looks at the class's active assignments only", async () => {
      boot({ ...classSubjects([]), [`POST ${P}/teaching-assignments`]: { status: 201, body: { assignment: assignment() } } });
      await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: TEACHER });
      const q = api.callsTo(`GET ${P}/teaching-assignments`)[0]!.query;
      expect([q.get("classId"), q.get("active")]).toEqual([C1, "true"]);
    });

    it("does nothing when the same teacher is named again, or none is named for an unassigned subject", async () => {
      boot(classSubjects([assignment()]));
      await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: TEACHER });
      await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S2, teacherId: null });
      expect(api.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    });

    it("says, in the API's words, that the new teacher must be an active member of staff (400)", async () => {
      boot({ ...classSubjects([assignment()]), [`PATCH ${P}/teaching-assignments/${AID}`]: refused("validation_error", 400, "staff_member_id must be an active staff member in this school") });
      const err = await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: TEACHER2 }).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 400 });
      expect(userMessage(err)).toBe("staff_member_id must be an active staff member in this school");
    });

    it("says so when the assignment was ended meanwhile (400 on change, 400 on clear)", async () => {
      boot({
        ...classSubjects([assignment()]),
        [`PATCH ${P}/teaching-assignments/${AID}`]: refused("validation_error", 400, "Archived teaching assignments cannot be changed; create a new one"),
        [`POST ${P}/teaching-assignments/${AID}/archive`]: refused("validation_error", 400, "Teaching assignment is already archived"),
      });
      expect(userMessage(await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: TEACHER2 }).then(() => null, (e: unknown) => e)))
        .toBe("Archived teaching assignments cannot be changed; create a new one");
      expect(userMessage(await setClassSubjectTeacher({ tenantId: T, classId: C1, subjectId: S1, teacherId: null }).then(() => null, (e: unknown) => e)))
        .toBe("Teaching assignment is already archived");
    });
  });
});

describe("promoting a class (W2.15)", () => {
  const PROMOTION = `POST ${P}/classes/${C1}/promotion`;
  const KEY = "promote-key-0001";
  const L = (n: number) => `l-${n}`;
  const done = { promotion: { promotion_id: "p1", class_id: C1, moved: 2, left: 1, departures: { graduated: 0, left: 1 }, destinations: [{ class_id: C2, count: 2 }] } };
  const body = { moves: [{ to_class_id: C2, learner_ids: [L(1), L(2)] }], leavers: [L(3)] };

  describe("apiPromoteClass", () => {
    it("sends one call with the moves and the leavers, the key as a header, and gives back what the API says", async () => {
      boot({ [PROMOTION]: { body: done } });
      const result = await apiPromoteClass(T, C1, body, KEY);
      expect(result).toEqual(done.promotion);
      expect(api.calls).toHaveLength(1);
      const call = api.callsTo(PROMOTION)[0]!;
      expect(call.body).toEqual(body);
      expect(call.headers["idempotency-key"]).toBe(KEY);
      expect(call.headers["x-tenant-id"]).toBe(T);
    });

    it("leaves an empty list out of the body (leavers only is a legal call)", async () => {
      boot({ [PROMOTION]: { body: { promotion: { ...done.promotion, moved: 0, destinations: [] } } } });
      await apiPromoteClass(T, C1, { moves: [], leavers: [L(3)] }, KEY);
      await apiPromoteClass(T, C1, { moves: [{ to_class_id: C2, learner_ids: [L(1)] }], leavers: [] }, KEY);
      expect(api.callsTo(PROMOTION).map((c) => c.body)).toEqual([{ leavers: [L(3)] }, { moves: [{ to_class_id: C2, learner_ids: [L(1)] }] }]);
    });

    it("sends Graduating rows as `graduates` and Leaving rows as `leavers`, each its own list, and gives back the API's departures", async () => {
      const answer = { promotion: { ...done.promotion, moved: 2, left: 2, departures: { graduated: 1, left: 1 } } };
      boot({ [PROMOTION]: { body: answer } });
      const result = await apiPromoteClass(T, C1, { moves: body.moves, leavers: [L(3)], graduates: [L(4)] }, KEY);
      expect(api.callsTo(PROMOTION)[0]!.body).toEqual({ moves: body.moves, leavers: [L(3)], graduates: [L(4)] });
      expect(result.departures).toEqual({ graduated: 1, left: 1 });
    });

    it("leaves `graduates` out of the body when nobody graduates, so an API from before it still accepts the call, and sends graduates alone when only they leave", async () => {
      boot({ [PROMOTION]: { body: done } });
      await apiPromoteClass(T, C1, { moves: body.moves, leavers: [L(3)], graduates: [] }, KEY);
      await apiPromoteClass(T, C1, { graduates: [L(4)] }, KEY);
      const [first, second] = api.callsTo(PROMOTION).map((c) => c.body as Record<string, unknown>);
      expect(first).toEqual(body);
      expect(first).not.toHaveProperty("graduates");
      expect(second).toEqual({ graduates: [L(4)] });
      expect(second).not.toHaveProperty("leavers");
    });

    it("sends `notify_families: true` only when asked, and a call without it is exactly the call it was (an API from before migration 149 accepts it)", async () => {
      boot({ [PROMOTION]: { body: done } });
      await apiPromoteClass(T, C1, body, KEY);
      await apiPromoteClass(T, C1, { ...body, notifyFamilies: false }, KEY);
      await apiPromoteClass(T, C1, { ...body, notifyFamilies: true }, KEY);
      const [plain, off, on] = api.callsTo(PROMOTION).map((c) => c.body as Record<string, unknown>);
      expect(plain).toEqual(body);
      expect(plain).not.toHaveProperty("notify_families");
      expect(off).toEqual(body);
      expect(off).not.toHaveProperty("notify_families");
      expect(on).toEqual({ ...body, notify_families: true });
      expect(on).not.toHaveProperty("notifyFamilies");
    });

    it("gives back `notices.sent` when the API answers it, and nothing when it does not (an API from before the notices)", async () => {
      boot({ [PROMOTION]: (call) => ({ body: { promotion: { ...done.promotion, ...((call.body as { notify_families?: boolean }).notify_families ? { notices: { sent: 7 } } : {}) } } }) });
      const told = await apiPromoteClass(T, C1, { ...body, notifyFamilies: true }, KEY);
      const plain = await apiPromoteClass(T, C1, body, KEY);
      expect(told.notices).toEqual({ sent: 7 });
      expect(plain.notices).toBeUndefined();
      expect(plain).toEqual(done.promotion);
    });

    it("sends what a Promote window call is made of: lists and `notify_families: true`, and a class teacher's window only moves plus the notices", async () => {
      boot({ [PROMOTION]: { body: done } });
      const rows = [{ id: L(1), target: C2 }, { id: L(2), target: PROMOTION_GRADUATE }, { id: L(3), target: PROMOTION_WITHDRAWN }];
      await apiPromoteClass(T, C1, promotionCallInput(planPromotion(C1, rows)), KEY);
      await apiPromoteClass(T, C1, promotionCallInput(planPromotion(C1, rows, { mayTakeOffRoll: false })), KEY);
      const [office, teacher] = api.callsTo(PROMOTION).map((c) => c.body);
      expect(office).toEqual({ moves: [{ to_class_id: C2, learner_ids: [L(1)] }], leavers: [L(3)], graduates: [L(2)], notify_families: true });
      expect(teacher).toEqual({ moves: [{ to_class_id: C2, learner_ids: [L(1)] }], notify_families: true });
    });

    it("sends the same key and the same body again on a retry, and the API answers the first result", async () => {
      const seen = new Set<string>();
      boot({
        [PROMOTION]: (call) => {
          const key = call.headers["idempotency-key"]!;
          const headers: Record<string, string> = seen.has(key) ? { "Idempotent-Replayed": "true" } : {};
          seen.add(key);
          return { body: done, headers };
        },
      });
      const first = await apiPromoteClass(T, C1, body, KEY);
      const again = await apiPromoteClass(T, C1, body, KEY);
      expect(again).toEqual(first);
      const [a, b] = api.callsTo(PROMOTION);
      expect(b!.body).toEqual(a!.body);
      expect(b!.headers["idempotency-key"]).toBe(a!.headers["idempotency-key"]);
    });

    it("says the limits in words and makes no request: nothing named, over 500 learners, over 50 classes", async () => {
      boot({ [PROMOTION]: { body: done } });
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `x-${i}`);
      const nothing = await apiPromoteClass(T, C1, { moves: [{ to_class_id: C2, learner_ids: [] }], leavers: [] }, KEY).then(() => null, (e: unknown) => e);
      expect(userMessage(nothing)).toBe("Choose at least one learner to move up or take off the roll.");
      const tooMany = await apiPromoteClass(T, C1, { moves: [{ to_class_id: C2, learner_ids: ids(300) }], leavers: ids(201) }, KEY).then(() => null, (e: unknown) => e);
      expect(userMessage(tooMany)).toContain("At most 500 learners");
      const exactly = await apiPromoteClass(T, C1, { moves: [{ to_class_id: C2, learner_ids: ids(300) }], leavers: ids(200) }, KEY);
      expect(exactly.promotion_id).toBe("p1");
      // Graduates count towards the 500 as leavers do.
      const gradsTooMany = await apiPromoteClass(T, C1, { moves: [{ to_class_id: C2, learner_ids: ids(300) }], leavers: ids(100), graduates: ids(101) }, KEY).then(() => null, (e: unknown) => e);
      expect(userMessage(gradsTooMany)).toContain("At most 500 learners");
      const graduatesOnlyNothing = await apiPromoteClass(T, C1, { graduates: [] }, KEY).then(() => null, (e: unknown) => e);
      expect(userMessage(graduatesOnlyNothing)).toBe("Choose at least one learner to move up or take off the roll.");
      const manyClasses = Array.from({ length: 51 }, (_, i) => ({ to_class_id: `class-${i}`, learner_ids: [`x-${i}`] }));
      const classes = await apiPromoteClass(T, C1, { moves: manyClasses }, KEY).then(() => null, (e: unknown) => e);
      expect(userMessage(classes)).toContain("at most 50 classes");
      expect(api.callsTo(PROMOTION)).toHaveLength(1); // only the one at exactly 500 went out
    });

    it("keeps the API's own sentence for a refusal: 400, 403, 409 and 422", async () => {
      const cases: [number, string, string][] = [
        [400, "validation_error", "Learners can only be promoted into a class of a later academic year than the class they are in"],
        [403, "forbidden", "Missing permission: resource.learner.write"],
        [409, "conflict", "Some of these learners are not active members of this class. Reload the class and try again."],
        [422, "idempotency_key_reused", "Idempotency-Key was used with a different request"],
      ];
      for (const [status, code, message] of cases) {
        boot({ [PROMOTION]: refused(code, status, message) });
        const err = await apiPromoteClass(T, C1, body, KEY).then(() => null, (e: unknown) => e);
        expect(err, String(status)).toMatchObject({ status });
        expect(userMessage(err), String(status)).toBe(message);
      }
    });
  });

  describe("what the person reads when it fails", () => {
    const fail = async (status: number, code: string, message: string, sentLeavers: boolean) => {
      boot({ [PROMOTION]: refused(code, status, message) });
      const err = await apiPromoteClass(T, C1, body, KEY).then(() => null, (e: unknown) => e);
      return describePromotionError(err, sentLeavers);
    };

    it("409: the API's sentence, then close and reopen the class", async () => {
      const text = await fail(409, "conflict", "Some of these learners are not active members of this class. Reload the class and try again.", false);
      expect(text).toBe("Some of these learners are not active members of this class. Reload the class and try again. Close this window and open the class again, then check who is still in it.");
    });

    it("400: the API's sentence, untouched", async () => {
      expect(await fail(400, "validation_error", "Every class to move learners into must be an active class of this school", true))
        .toBe("Every class to move learners into must be an active class of this school");
    });

    it("403: the API's sentence, and the People right when leavers were sent", async () => {
      expect(await fail(403, "forbidden", "Missing permission: resource.academics.write", false)).toBe("Missing permission: resource.academics.write");
      expect(await fail(403, "forbidden", "Missing permission: resource.learner.write", true))
        .toBe("Missing permission: resource.learner.write Taking learners off the roll needs the People right as well as the Academics right.");
    });

    it("422 is said without the developer's words, and a failure with no answer says nothing is applied twice", async () => {
      expect(await fail(422, "idempotency_key_reused", "Idempotency-Key was used with a different request", false)).not.toMatch(/Idempotency/i);
      boot({ [PROMOTION]: { networkError: true } });
      const err = await apiPromoteClass(T, C1, body, KEY).then(() => null, (e: unknown) => e);
      expect(describePromotionError(err, false)).toBe("Can't reach the server. Check your connection and try again. Press Apply again to try once more. Nothing is applied twice.");
    });
  });

  describe("the roster", () => {
    const memberships = [membership(C1, 3), membership(C1, 1), membership(C1, 2), membership(C1, 9)];
    const roster = (extra: Record<string, FakeRoute> = {}) => ({
      [`GET ${P}/class-memberships`]: list("memberships", memberships),
      // Learner 2 is archived (their membership is still active); learner 9 is not in this list at all.
      [`GET ${P}/learners`]: list("learners", [learner(3), learner(1), learner(4), { ...learner(2), active: false }]),
      ...extra,
    });

    it("lists the class's active learners by name, with no login id, and asks for this class's active memberships only", async () => {
      boot(roster());
      const rows = await fetchPromotionRoster(C1);
      expect(rows).toEqual([
        { id: "l-1", full_name: "Learner 1", admission_no: "1001", profile_id: null },
        { id: "l-3", full_name: "Learner 3", admission_no: "1003", profile_id: null },
      ]);
      const q = api.callsTo(`GET ${P}/class-memberships`)[0]!.query;
      expect(q.get("classId")).toBe(C1);
      expect(q.get("active")).toBe("true");
      expect(api.callsTo(`GET ${P}/learners`)[0]!.query.get("active")).toBe("true");
    });

    it("reads every page of both lists", async () => {
      boot(roster({
        [`GET ${P}/class-memberships`]: (call) => (call.query.get("cursor") ? list("memberships", [membership(C1, 3)]) : list("memberships", [membership(C1, 1)], "next")),
        [`GET ${P}/learners`]: (call) => (call.query.get("cursor") ? list("learners", [learner(3)]) : list("learners", [learner(1)], "next")),
      }));
      expect((await fetchPromotionRoster(C1)).map((r) => r.id)).toEqual(["l-1", "l-3"]);
    });

    it("raises the API's refusal when the person may not read learners, instead of showing an empty class", async () => {
      boot(roster({ [`GET ${P}/learners`]: refused("forbidden", 403, "Missing permission: resource.learner.read") }));
      const err = await fetchPromotionRoster(C1).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 403 });
      expect(userMessage(err)).toBe("Missing permission: resource.learner.read");
    });
  });

  describe("the classes learners can go to", () => {
    const next = (id: string, name: string, form: number, stream: string | null, o: Record<string, unknown> = {}) =>
      klass({ id, name, form_level: form, stream, academic_year_id: NEXT_YEAR, ...o });
    const years = [
      year(),
      year({ id: OLD_YEAR, label: "2025", starts_on: "2025-01-01", is_current: false }),
      year({ id: NEXT_YEAR, label: "2027", starts_on: "2027-01-01", is_current: false }),
      year({ id: "empty-year", label: "2028", starts_on: "2028-01-01", is_current: false }),
    ];
    const school = (classes: unknown[]) => ({
      [`GET ${P}/academic-years`]: list("academic_years", years),
      [`GET ${P}/classes`]: list("classes", classes),
    });

    it("gives the active classes of years that start after the class's own year, grouped by year, and nothing else", async () => {
      boot(school([
        klass(), // the class being promoted, 2026
        klass({ id: "old", name: "Form 2 Old", academic_year_id: OLD_YEAR }),
        klass({ id: "same", name: "Form 3 West", form_level: 3, academic_year_id: YEAR }),
        next(C3, "Form 3 West", 3, "West"),
        next(C2, "Form 3 East", 3, "East"),
      ]));
      const out = await apiFetchPromotionTargets(T, C1);
      expect(out.map((y) => [y.label, y.classes.map((c) => c.name)])).toEqual([["2027", ["Form 3 East", "Form 3 West"]]]);
      expect(out[0]!.id).toBe(NEXT_YEAR);
      expect(out[0]!.classes[0]).toMatchObject({ id: C2, level: "secondary", form_level: 3, stream: "East" });
      // Asked for active classes of every year, not only the current one.
      const q = api.callsTo(`GET ${P}/classes`)[0]!.query;
      expect(q.get("active")).toBe("true");
      expect(q.get("academicYearId")).toBeNull();
    });

    it("is empty when the school has no later year, or no class in one", async () => {
      // 2027 and 2028 exist, but no active class is in either of them.
      boot(school([klass(), klass({ id: "same", name: "Form 3 West", form_level: 3 })]));
      expect(await apiFetchPromotionTargets(T, C1)).toEqual([]);
      // No later year at all.
      boot({ ...school([klass()]), [`GET ${P}/academic-years`]: list("academic_years", [year(), year({ id: OLD_YEAR, label: "2025", starts_on: "2025-01-01", is_current: false })]) });
      expect(await apiFetchPromotionTargets(T, C1)).toEqual([]);
    });

    it("lists two later years earliest first (2028 is given first by the API)", async () => {
      boot({
        ...school([klass(), klass({ id: C4, name: "Form 4 West", form_level: 4, academic_year_id: "empty-year" }), next(C3, "Form 3 West", 3, "West")]),
        [`GET ${P}/academic-years`]: list("academic_years", [...years].reverse()),
      });
      expect((await apiFetchPromotionTargets(T, C1)).map((y) => y.label)).toEqual(["2027", "2028"]);
    });

    it("refuses a class that is not one of the school's active classes", async () => {
      boot(school([next(C3, "Form 3 West", 3, "West")]));
      const err = await apiFetchPromotionTargets(T, C1).then(() => null, (e: unknown) => e);
      expect(userMessage(err)).toContain("not on the school's list of classes any more");
    });
  });
});

describe("archive a term, archive a subject, restore a class (migration 192)", () => {
  const ARCHIVED_AT = "2026-03-01T00:00:00Z";

  describe("restoring a class", () => {
    const restore = `POST ${P}/classes/${C1}/restore`;

    it("is one POST to the restore route, and nothing else", async () => {
      boot({ [restore]: { body: { school_class: klass() } } });
      await restoreClass(C1);
      expect(api.calls.map((c) => `${c.method} ${c.path.replace(P, "")}`)).toEqual([`POST /classes/${C1}/restore`]);
    });

    it("is refused for a class that is not archived, in the API's own words", async () => {
      boot({ [restore]: refused("validation_error", 400, "Class is not archived") });
      expect(userMessage(await restoreClass(C1).then(() => null, (e: unknown) => e))).toBe("Class is not archived");
    });

    it("tells a person without the Academics area why, and does not retry", async () => {
      boot({ [restore]: refused("forbidden", 403, "Missing permission: resource.academics.write") });
      const err = await restoreClass(C1).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 403 });
      expect(api.callsTo(restore)).toHaveLength(1);
    });

    it("lists the current year's archived classes, youngest year first, asking the API for the archived ones of that year only", async () => {
      boot({
        [`GET ${P}/academic-years`]: list("academic_years", [year()]),
        [`GET ${P}/classes`]: list("classes", [
          klass({ id: C2, name: "Form 3 East", form_level: 3, active: false, archived_at: ARCHIVED_AT }),
          klass({ id: C1, name: "Form 1 West", form_level: 1, active: false, archived_at: ARCHIVED_AT }),
        ]),
      });
      const rows = await fetchArchivedClasses(T);
      expect(rows.map((c) => c.name)).toEqual(["Form 1 West", "Form 3 East"]);
      const ask = api.callsTo(`GET ${P}/classes`)[0]!;
      expect(ask.query.get("academicYearId")).toBe(YEAR);
      expect(ask.query.get("active")).toBe("false");
    });
  });

  describe("archiving a subject", () => {
    const archive = `POST ${P}/subjects/${S1}/archive`;

    it("is one POST to the archive route, to the school the tab is in", async () => {
      boot({ [archive]: { body: { subject: subject({ active: false, archived_at: ARCHIVED_AT }) } } });
      await archiveSubject(S1);
      expect(api.calls.map((c) => `${c.method} ${c.path.replace(P, "")}`)).toEqual([`POST /subjects/${S1}/archive`]);
    });

    it("says it plainly when the subject is already archived", async () => {
      boot({ [archive]: refused("validation_error", 400, "Subject is already archived") });
      expect(userMessage(await archiveSubject(S1).then(() => null, (e: unknown) => e))).toBe("Subject is already archived");
    });

    it("tells a person without the Academics area why, and does not retry", async () => {
      boot({ [archive]: refused("forbidden", 403, "Missing permission: resource.academics.write") });
      expect(await archiveSubject(S1).then(() => null, (e: unknown) => e)).toMatchObject({ status: 403 });
      expect(api.callsTo(archive)).toHaveLength(1);
    });

    it("lists the archived subjects apart, by name, asking for active=false", async () => {
      boot({
        [`GET ${P}/subjects`]: list("subjects", [
          subject({ id: S2, name: "Woodwork", code: "WW", active: false, archived_at: ARCHIVED_AT }),
          subject({ name: "Agriculture", code: "AGR", active: false, archived_at: ARCHIVED_AT }),
        ]),
      });
      expect((await fetchArchivedSubjects(T)).map((s) => s.name)).toEqual(["Agriculture", "Woodwork"]);
      expect(api.callsTo(`GET ${P}/subjects`)[0]!.query.get("active")).toBe("false");
    });

    it("the subject list a screen PICKS from leaves archived subjects out; the list that only NAMES a subject keeps them", async () => {
      boot({
        [`GET ${P}/subjects`]: list("subjects", [subject(), subject({ id: S2, name: "Woodwork", code: "WW", active: false, archived_at: ARCHIVED_AT })]),
      });
      expect((await listApiSubjects(T)).map((s) => s.name)).toEqual(["English"]);
      expect((await listApiSubjects(T, { includeArchived: true })).map((s) => s.name)).toEqual(["English", "Woodwork"]);
      clearTeachingLookups();
      const names = await apiSubjectNames(T);
      expect(names.get(S2)).toBe("Woodwork");
    });
  });

  describe("archiving a term", () => {
    const archive = `POST ${P}/academic-terms/${CURRENT_TERM}/archive`;

    it("is one POST to the archive route", async () => {
      boot({ [archive]: { body: { term: term({ is_current: false, archived_at: ARCHIVED_AT }) } } });
      await archiveTerm(T, CURRENT_TERM);
      expect(api.calls.map((c) => `${c.method} ${c.path.replace(P, "")}`)).toEqual([`POST /academic-terms/${CURRENT_TERM}/archive`]);
    });

    it("gives the person the API's sentence for the current term and for a term with records", async () => {
      boot({ [archive]: refused("conflict", 409, "This is the current term. Make another term the current one first, then archive this one.") });
      expect(userMessage(await archiveTerm(T, CURRENT_TERM).then(() => null, (e: unknown) => e))).toContain("current term");
      boot({ [archive]: refused("conflict", 409, "This term has records (fees, homework), so it cannot be archived. Only a term nothing is recorded against can be.") });
      expect(userMessage(await archiveTerm(T, CURRENT_TERM).then(() => null, (e: unknown) => e))).toContain("(fees, homework)");
    });

    it("lists the current year's terms by number, asking only for that year (the API leaves archived terms out by default)", async () => {
      boot({
        [`GET ${P}/academic-years`]: list("academic_years", [year()]),
        [`GET ${P}/academic-terms`]: list("terms", [term(), term({ id: "t1", index: 1, label: "Term 1, 2026", is_current: false })]),
      });
      const rows = await fetchCurrentYearTerms(T);
      expect(rows.map((r) => r.name)).toEqual(["Term 1, 2026", "Term 2, 2026"]);
      const ask = api.callsTo(`GET ${P}/academic-terms`)[0]!;
      expect(ask.query.get("academicYearId")).toBe(YEAR);
      expect(ask.query.has("include_archived")).toBe(false);
    });

    it("has no terms to list while no year is current", async () => {
      boot({ [`GET ${P}/academic-years`]: list("academic_years", [year({ is_current: false })]) });
      expect(await fetchCurrentYearTerms(T)).toEqual([]);
      expect(api.callsTo(`GET ${P}/academic-terms`)).toHaveLength(0);
    });
  });

  it("the three controls are on where the API has the endpoints", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    const caps = setupCapabilities();
    for (const name of ["restoreClass", "archiveSubject", "archiveTerm"] as const) expect(caps[name], name).toBe(true);
  });
});

describe("what the API cannot do yet", () => {
  it("throws NotOnApiError rather than doing nothing", async () => {
    boot({});
    // The promotion is one call now (apiPromoteClass); the separate steps the Supabase screen made are gone.
    const attempts = [
      () => saveSchoolLogo(T, "https://x/logo.png"),
      () => sendInAppNotices({ tenantId: T, authorId: "u", notices: [{ userId: "g", subject: "s", body: "b" }] }),
    ];
    for (const attempt of attempts) {
      const err = await attempt().then(() => null, (e: unknown) => e);
      expect(isNotOnApiError(err)).toBe(true);
    }
    expect(api.calls).toHaveLength(0);
  });
});

describe("setupCapabilities", () => {
  it("offers on the API what the API does, and nothing it cannot", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    const caps = setupCapabilities();
    // Backed by migration 101 (docs/web-on-api/api-gap-fixes.md) and W1.9 (timetable slot edit/archive).
    for (const name of ["changeClassTeacher", "classRoom", "editClassRoom", "deleteClass", "classTimetable", "editSubject", "subjectDetails", "editSubjectLevelAndCore", "changeSubjectTeacher"] as const) {
      expect(caps[name], name).toBe(true);
    }
    // W2.15: promoting a class is one call into a class of a later academic year.
    expect(caps.promoteClass).toBe(true);
    // "Set up next year" makes next year's classes so promotion has somewhere to go: only where a class belongs to an academic year.
    expect(caps.nextYearClasses).toBe(true);
    // The KICD catalogue (subject-to-learning-area link), the school crest (storage) and the AI settings panel are all backed now.
    // `subjectLearningArea` is the API-only "Learning area" choice on a subject (it links, or makes, the school's own learning area).
    for (const name of ["kicdCatalogue", "subjectLearningArea", "schoolCrest", "aiSettings"] as const) {
      expect(caps[name], name).toBe(true);
    }
    // W2.20: the fee structure step counts the term's fee items from the finance list, and the payment methods form saves to the school profile.
    expect(caps.feeSetup).toBe(true);
    expect(caps.paymentMethods).toBe(true);
    // Playgroup: the API database accepts it (migration 180).
    expect(caps.playgroupLevel).toBe(true);
  });
});

describe("pickableLevels (what a person may pick when adding a class or a subject)", () => {
  const primary = { level: "primary" as const, level_known: true };

  it("offers Playgroup, Pre-primary, Primary and Junior school to a primary school on the API build", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    expect(pickableLevels(primary)).toEqual(["playgroup", "pre_primary", "primary", "junior_secondary"]);
  });

  it("never offers a known secondary school Playgroup, and lists every level for a school whose kind is not on record", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    expect(pickableLevels({ level: "secondary", level_known: true })).toEqual(["junior_secondary", "senior_school", "secondary"]);
    expect(pickableLevels({ level: "secondary", level_known: false })).toEqual(["playgroup", "pre_primary", "primary", "junior_secondary", "senior_school", "secondary"]);
  });
});

describe("the Promote window's one read (the promotion roster)", () => {
  const rosterClass = (id: string, name: string, yearId: string, form: number, stream: string | null) =>
    ({ id, name, academic_year_id: yearId, education_level: "secondary", form_level: form, pathway: null, stream, room: null });
  const rosterBody = (o: Record<string, unknown> = {}) => ({
    promotion_roster: {
      class: rosterClass(C1, "Form 2 West", YEAR, 2, "West"),
      current_academic_year_id: YEAR,
      years: [{ id: NEXT_YEAR, label: "2027", starts_on: "2027-01-01", ends_on: "2027-12-31", is_current: false }],
      targets: [rosterClass(C3, "Form 3 West", NEXT_YEAR, 3, "West")],
      learners: [{ id: "l-1", full_name: "Learner 1", admission_no: "1001" }, { id: "l-3", full_name: "Learner 3", admission_no: "1003" }],
      truncated: false,
      ...o,
    },
  });
  const READ = `GET ${P}/classes/${C1}/promotion-roster`;
  const OTHER_READS = [`GET ${P}/classes`, `GET ${P}/academic-years`, `GET ${P}/class-memberships`, `GET ${P}/learners`];

  it("builds the whole window from ONE request: none of the lists the window used to read is asked for", async () => {
    boot({ [READ]: { body: rosterBody() } });
    const w = await apiFetchPromotionRosterRead(T, C1);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([READ]);
    for (const r of OTHER_READS) expect(api.callsTo(r)).toHaveLength(0);
    expect(w.sourceClass).toMatchObject({ id: C1, name: "Form 2 West", form_level: 2, stream: "West" });
    expect(w.years.map((y) => [y.label, y.classes.map((c) => c.id)])).toEqual([["2027", [C3]]]);
    expect(w.learners.map((l) => l.id)).toEqual(["l-1", "l-3"]);
    expect(w.currentAcademicYearId).toBe(YEAR);
    expect(w.truncated).toBe(false);
    expect(api.callsTo(READ)[0]!.headers["x-tenant-id"]).toBe(T);
  });

  it("says when the answer was cut short", async () => {
    boot({ [READ]: { body: rosterBody({ truncated: true }) } });
    expect((await apiFetchPromotionRosterRead(T, C1)).truncated).toBe(true);
  });

  it("raises the API's refusal (a teacher of another class, an unknown class) instead of showing an empty window", async () => {
    boot({ [READ]: refused("forbidden", 403, "Missing permission: resource.academics.write") });
    const err = await apiFetchPromotionRosterRead(T, C1).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ status: 403 });
    expect(userMessage(err)).toBe("Missing permission: resource.academics.write");
    boot({ [READ]: refused("not_found", 404, "Class not found") });
    expect(await apiFetchPromotionRosterRead(T, C1).then(() => null, (e: unknown) => e)).toMatchObject({ status: 404 });
  });

  describe("whether the person may take learners off the roll", () => {
    const perms = (codes: string[]) => ({ "GET /v1/rbac/permissions": list("items", codes) });

    it("is yes for someone who holds the People right (resource.learner.write), no for a class teacher or an Academics-only administrator", async () => {
      boot(perms(["resource.academics.write", "resource.learner.write"]));
      expect(await apiMayTakeLearnersOffRoll(T)).toBe(true);
      boot(perms(["resource.academics.write", "resource.teaching.read"]));
      expect(await apiMayTakeLearnersOffRoll(T)).toBe(false);
      boot(perms(["resource.learner.read"]));
      expect(await apiMayTakeLearnersOffRoll(T)).toBe(false);
    });

    it("is NO when the permission list cannot be read (the choices stay hidden rather than offered and refused)", async () => {
      boot({ "GET /v1/rbac/permissions": refused("internal_error", 500, "boom") });
      expect(await apiMayTakeLearnersOffRoll(T)).toBe(false);
    });
  });
});
