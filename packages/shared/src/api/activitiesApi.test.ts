import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addActivityMembers, createActivity, deleteActivity, deleteActivityEvent, fetchActiveLearners, fetchActivities, fetchActivityEvents,
  fetchActivityMembers, fetchEventParticipants, fetchMemberCounts, fetchMyPatronActivityIds, fetchTeachers,
  loadLearnerActivitiesForOffice, loadTermActivities, removeActivityMember, saveActivityEvent, saveParticipantResult, setActivityPatrons,
  setEventParticipants, setMemberRole, updateActivity, validateActivity, type EventInput,
} from "../activities";
import { initBackend } from "../backend";
import { activitiesCapabilities, NotOnApiError } from "../capabilities";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { activityFromApi, HIDDEN_MEMBER_NAME, isActivityFeeConflict, parseAlreadyInActivityOfFee, ActivityFeeConflictError } from "./activitiesApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const A1 = "a1111111-1111-4111-8111-111111111111";
const A2 = "a2222222-2222-4222-8222-222222222222";
const L1 = "51111111-1111-4111-8111-111111111111";
const L2 = "52222222-2222-4222-8222-222222222222";
const L3 = "53333333-3333-4333-8333-333333333333";
const U1 = "61111111-1111-4111-8111-111111111111";
const U2 = "62222222-2222-4222-8222-222222222222";

const stamp = { created_at: "2026-11-20T08:00:00Z", updated_at: "2026-11-20T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no"): FakeReply => ({ status, body: { error: { code, message } } });

const apiActivity = (o: Record<string, unknown> = {}) => ({
  id: A1, tenant_id: T, name: "Football (boys)", category: "sport", description: "Training twice a week", meeting_schedule: "Tue 4pm",
  active: true, archived_at: null, created_at: "2026-11-20T08:00:00Z", ...o,
});
const apiPatron = (userId: string, name: string) => ({ teacher_user_id: userId, full_name: name });
const patronsOf = (...patrons: { teacher_user_id: string; full_name: string }[]): FakeReply => ({ body: { patrons } });
const apiMember = (o: Record<string, unknown> = {}) => ({ learner_id: L1, role: null, joined_on: "2026-11-21", ...o });
const apiLearner = (o: Record<string, unknown> = {}) => ({
  id: L1, tenantId: T, admission_no: "ADM-1001", full_name: "Amina Ochieng", gender: "female", date_of_birth: "2011-03-14",
  boarding: false, active: true, archived_at: null, ...stamp, ...o,
});
const apiStaff = (o: Record<string, unknown> = {}) => ({
  id: "81111111-1111-4111-8111-111111111111", tenantId: T, full_name: "David Kamau", staff_title: "Teacher", classification: "teacher",
  phone: null, email: null, userId: U1, active: true, archived_at: null, ...stamp, ...o,
});
const apiYear = { id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp };
const apiClass = { id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 1 East", form_level: 1, education_level: "secondary", pathway: null, stream: "East", class_teacher_staff_id: null, active: true, archived_at: null, ...stamp };
const apiMembership = (learnerId: string) => ({ id: `m-${learnerId}`, tenantId: T, learner_id: learnerId, class_id: C1, academic_year_id: YEAR, active: true, archived_at: null, ...stamp });

const P = `/v1/tenants/${T}`;
let api: FakeApi;

// A school administrator, who holds every code the screens look for, unless a test says otherwise.
const ADMIN_PERMS: FakeRoute = list("items", ["resource.activity.read", "resource.activity.write", "resource.staff.read", "resource.learner.read", "resource.academics.read"]);

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi({ "GET /v1/rbac/permissions": ADMIN_PERMS, ...routes });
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
  initBackend({ kind: "supabase" });
});

describe("what the activities screen offers", () => {
  it("offers everything on Supabase and on the API", () => {
    initBackend({ kind: "supabase" });
    expect(activitiesCapabilities()).toEqual({ editActivity: true, deleteActivity: true, listPatrons: true, editMemberRole: true, removeMember: true, events: true });
    initBackend({ kind: "api", apiUrl: BASE });
    expect(activitiesCapabilities()).toEqual({ editActivity: true, deleteActivity: true, listPatrons: true, editMemberRole: true, removeMember: true, events: true });
  });

  it("maps an API activity to the screen's row, with its patrons by sign-in id when they are read", () => {
    expect(activityFromApi(apiActivity() as never)).toEqual({
      id: A1, tenantId: T, name: "Football (boys)", category: "sport", description: "Training twice a week", meetingSchedule: "Tue 4pm", active: true, patrons: [],
    });
    expect(activityFromApi(apiActivity({ active: false }) as never, [apiPatron(U1, "David Kamau")] as never)).toMatchObject({
      active: false, patrons: [{ id: U1, name: "David Kamau" }],
    });
  });
});

describe("reading activities", () => {
  it("lists every page of activities, by name, each with its patrons, and keeps a closed one", async () => {
    boot({
      [`GET ${P}/activities`]: (call) => (call.query.get("cursor") === "p2"
        ? list("activities", [apiActivity({ id: A2, name: "Choir", category: "arts", active: false })])
        : list("activities", [apiActivity()], "p2")),
      [`GET ${P}/activities/${A1}/patrons`]: patronsOf(apiPatron(U1, "David Kamau"), apiPatron(U2, "Zed Odhiambo")),
      [`GET ${P}/activities/${A2}/patrons`]: patronsOf(),
    });
    const rows = await fetchActivities(T);
    expect(rows.map((r) => [r.name, r.category, r.active])).toEqual([["Choir", "arts", false], ["Football (boys)", "sport", true]]);
    expect(rows.map((r) => r.patrons)).toEqual([[], [{ id: U1, name: "David Kamau" }, { id: U2, name: "Zed Odhiambo" }]]);
    expect(api.callsTo(`GET ${P}/activities`)).toHaveLength(2);
    expect(api.callsTo(`GET ${P}/activities`)[0]!.query.get("limit")).toBe("200");
    expect(api.callsTo(`GET ${P}/activities/${A1}/patrons`)).toHaveLength(1);
  });

  it("does not ask for activities, members or patrons when the person holds no Activities area (a plain teacher): the page says so without a refused read", async () => {
    boot({
      "GET /v1/rbac/permissions": list("items", ["resource.attendance.read"]),
      [`GET ${P}/activities`]: refused("forbidden", 403, "Missing permission"),
    });
    const [rows, mine, counts] = await Promise.allSettled([fetchActivities(T), fetchMyPatronActivityIds(U1), fetchMemberCounts(T)]);
    for (const r of [rows, mine, counts]) {
      expect(r.status).toBe("rejected");
      if (r.status === "rejected") expect(r.reason).toMatchObject({ status: 403, code: "forbidden" });
    }
    expect(api.callsTo(`GET ${P}/activities`)).toHaveLength(0);
    // The permission list is read once for all three asks.
    expect(api.callsTo("GET /v1/rbac/permissions")).toHaveLength(1);
  });

  it("lets the API decide when the permission list itself cannot be read", async () => {
    boot({
      "GET /v1/rbac/permissions": { networkError: true },
      [`GET ${P}/activities`]: list("activities", [apiActivity()]),
      [`GET ${P}/activities/${A1}/patrons`]: patronsOf(),
    });
    expect((await fetchActivities(T)).map((r) => r.name)).toEqual(["Football (boys)"]);
    expect(api.callsTo(`GET ${P}/activities`)).toHaveLength(1);
  });

  it("leaves out an activity that was archived between the list and its patron read", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity(), apiActivity({ id: A2, name: "Choir" })]),
      [`GET ${P}/activities/${A1}/patrons`]: refused("not_found", 404, "Activity not found"),
      [`GET ${P}/activities/${A2}/patrons`]: patronsOf(apiPatron(U1, "David Kamau")),
    });
    expect((await fetchActivities(T)).map((r) => r.name)).toEqual(["Choir"]);
  });

  it("fails the list when a patron list cannot be read for any other reason", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity()]),
      [`GET ${P}/activities/${A1}/patrons`]: refused("forbidden", 403, "Missing permission"),
    });
    await expect(fetchActivities(T)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("finds the activities a teacher is patron of from the patron lists, with one set of reads for the page's two asks", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity(), apiActivity({ id: A2, name: "Choir" })]),
      [`GET ${P}/activities/${A1}/patrons`]: patronsOf(apiPatron(U1, "David Kamau")),
      [`GET ${P}/activities/${A2}/patrons`]: patronsOf(apiPatron(U2, "Zed Odhiambo")),
    });
    // The teacher page asks for both in the same turn: they share the reads.
    const [rows, mine] = await Promise.all([fetchActivities(T), fetchMyPatronActivityIds(U1)]);
    expect(rows).toHaveLength(2);
    expect([...mine]).toEqual([A1]);
    expect(api.callsTo(`GET ${P}/activities`)).toHaveLength(1);
    expect(api.callsTo(`GET ${P}/activities/${A1}/patrons`)).toHaveLength(1);
    // Asked again later (after a save, say), it reads again.
    expect([...(await fetchMyPatronActivityIds(U2))]).toEqual([A2]);
    expect(api.callsTo(`GET ${P}/activities`)).toHaveLength(2);
  });

  it("gives a teacher who is patron of nothing an empty set, and passes a refusal on", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity()]),
      [`GET ${P}/activities/${A1}/patrons`]: patronsOf(apiPatron(U2, "Zed Odhiambo")),
    });
    expect((await fetchMyPatronActivityIds(U1)).size).toBe(0);
    api.on(`GET ${P}/activities`, refused("forbidden", 403, "Missing permission"));
    await expect(fetchMyPatronActivityIds(U1)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("passes a refusal on, so a person who may not read activities is told and not shown an empty list", async () => {
    boot({ [`GET ${P}/activities`]: refused("forbidden", 403, "Missing permission") });
    const err = await fetchActivities(T).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("forbidden");
  });

  it("counts the members of each activity, across pages", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity(), apiActivity({ id: A2, name: "Choir" })]),
      [`GET ${P}/activities/${A1}/members`]: (call) => (call.query.get("cursor") === "p2"
        ? list("members", [apiMember({ learner_id: L3 })])
        : list("members", [apiMember(), apiMember({ learner_id: L2 })], "p2")),
      [`GET ${P}/activities/${A2}/members`]: list("members", []),
    });
    const counts = await fetchMemberCounts(T);
    expect(counts.get(A1)).toBe(3);
    expect(counts.get(A2)).toBe(0);
  });

  it("fails the counts when one activity's members cannot be read", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity()]),
      [`GET ${P}/activities/${A1}/members`]: refused("forbidden", 403),
    });
    await expect(fetchMemberCounts(T)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("names the members from the learner list and their classes, newest role kept, sorted by name", async () => {
    boot({
      [`GET ${P}/activities/${A1}/members`]: list("members", [
        apiMember({ learner_id: L2, role: "Captain", joined_on: "2026-11-22" }),
        apiMember({ learner_id: L1 }),
      ]),
      [`GET ${P}/learners`]: list("learners", [apiLearner(), apiLearner({ id: L2, admission_no: "ADM-1002", full_name: "Brian Mwangi" })]),
      [`GET ${P}/academic-years`]: list("academic_years", [apiYear]),
      [`GET ${P}/classes`]: list("classes", [apiClass]),
      [`GET ${P}/class-memberships`]: list("memberships", [apiMembership(L1)]),
    });
    expect(await fetchActivityMembers(A1)).toEqual([
      { studentId: L1, name: "Amina Ochieng", className: "Form 1 East", role: null, joinedOn: "2026-11-21" },
      { studentId: L2, name: "Brian Mwangi", className: "", role: "Captain", joinedOn: "2026-11-22" },
    ]);
  });

  it("reads a member who has since been archived one by one", async () => {
    boot({
      [`GET ${P}/activities/${A1}/members`]: list("members", [apiMember(), apiMember({ learner_id: L3 })]),
      [`GET ${P}/learners`]: list("learners", [apiLearner()]),
      [`GET ${P}/learners/${L3}`]: { body: { learner: apiLearner({ id: L3, full_name: "Carol Wanjiru", active: false, archived_at: "2026-11-01T00:00:00Z" }) } },
      [`GET ${P}/academic-years`]: list("academic_years", []),
    });
    const rows = await fetchActivityMembers(A1);
    expect(rows.map((r) => r.name)).toEqual(["Amina Ochieng", "Carol Wanjiru"]);
    expect(api.callsTo(`GET ${P}/learners/${L3}`)).toHaveLength(1);
  });

  it("shows members without names, and says so, to someone who may not read learners", async () => {
    boot({
      [`GET ${P}/activities/${A1}/members`]: list("members", [apiMember({ role: "Goalkeeper" })]),
      [`GET ${P}/learners`]: refused("forbidden", 403),
      [`GET ${P}/academic-years`]: refused("forbidden", 403),
    });
    expect(await fetchActivityMembers(A1)).toEqual([
      { studentId: L1, name: HIDDEN_MEMBER_NAME, className: "", role: "Goalkeeper", joinedOn: "2026-11-21", nameHidden: true },
    ]);
    expect(api.callsTo(`GET ${P}/learners/${L1}`)).toHaveLength(0);
  });

  it("fails when the members themselves cannot be read", async () => {
    boot({ [`GET ${P}/activities/${A1}/members`]: refused("not_found", 404, "Activity not found") });
    await expect(fetchActivityMembers(A1)).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists the active learners for the picker with their classes, and does without classes when they cannot be read", async () => {
    boot({
      [`GET ${P}/learners`]: list("learners", [apiLearner({ id: L2, admission_no: "ADM-1002", full_name: "Brian Mwangi" }), apiLearner()]),
      [`GET ${P}/academic-years`]: list("academic_years", [apiYear]),
      [`GET ${P}/classes`]: list("classes", [apiClass]),
      [`GET ${P}/class-memberships`]: list("memberships", [apiMembership(L1), apiMembership(L2)]),
    });
    expect(await fetchActiveLearners(T)).toEqual([
      { id: L1, name: "Amina Ochieng", className: "Form 1 East", admissionNo: "ADM-1001" },
      { id: L2, name: "Brian Mwangi", className: "Form 1 East", admissionNo: "ADM-1002" },
    ]);
    expect(api.callsTo(`GET ${P}/learners`)[0]!.query.get("active")).toBe("true");

    api.on(`GET ${P}/class-memberships`, refused("forbidden", 403));
    expect((await fetchActiveLearners(T)).map((l) => l.className)).toEqual(["", ""]);
  });

  it("refuses the picker's learners to someone who may not read them", async () => {
    boot({ [`GET ${P}/learners`]: refused("forbidden", 403) });
    await expect(fetchActiveLearners(T)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("offers only teachers who have a sign-in, by that sign-in's id", async () => {
    boot({
      [`GET ${P}/staff`]: list("staff", [
        apiStaff({ full_name: "Zed Odhiambo", userId: U2 }),
        apiStaff({ id: "82222222-2222-4222-8222-222222222222", full_name: "No Login", userId: null }),
        apiStaff({ id: "83333333-3333-4333-8333-333333333333", full_name: "A Driver", classification: "driver", userId: "63333333-3333-4333-8333-333333333333" }),
        apiStaff(),
      ]),
    });
    expect(await fetchTeachers(T)).toEqual([{ id: U1, name: "David Kamau" }, { id: U2, name: "Zed Odhiambo" }]);
  });

  it("offers no teachers to someone who may not read the staff list", async () => {
    boot({ [`GET ${P}/staff`]: refused("forbidden", 403) });
    expect(await fetchTeachers(T)).toEqual([]);
  });
});

describe("writing activities", () => {
  it("creates an activity and returns its id", async () => {
    boot({ [`POST ${P}/activities`]: { status: 201, body: { activity: apiActivity({ id: A2 }) } } });
    const id = await createActivity(T, { name: "Choir", category: "arts", description: "Sundays", meetingSchedule: "Sun 2pm" });
    expect(id).toBe(A2);
    expect(api.callsTo(`POST ${P}/activities`)[0]!.body).toEqual({ name: "Choir", category: "arts", description: "Sundays", meeting_schedule: "Sun 2pm" });
  });

  it("says plainly when the name is taken", async () => {
    boot({ [`POST ${P}/activities`]: refused("conflict", 409, "An activity with this name already exists") });
    await expect(createActivity(T, { name: "Choir", category: "arts", description: "", meetingSchedule: "" })).rejects.toThrow("There's already an activity with that name.");
  });

  it("passes any other refusal on, as it is", async () => {
    boot({ [`POST ${P}/activities`]: refused("forbidden", 403, "Missing permission") });
    const err = await createActivity(T, { name: "Choir", category: "arts", description: "", meetingSchedule: "" }).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("forbidden");
  });

  it("adds each new patron with a call of its own", async () => {
    boot({ [`POST ${P}/activities/${A1}/patrons`]: { status: 204 } });
    await setActivityPatrons(T, A1, [], [U1, U2]);
    expect(api.callsTo(`POST ${P}/activities/${A1}/patrons`).map((c) => c.body)).toEqual([{ teacher_user_id: U1 }, { teacher_user_id: U2 }]);
  });

  it("sends nothing when no patron is new", async () => {
    boot({});
    await setActivityPatrons(T, A1, [U1], [U1]);
    expect(api.calls).toHaveLength(0);
  });

  it("takes a patron away with a call of its own, by sign-in id", async () => {
    boot({ [`DELETE ${P}/activities/${A1}/patrons/${U1}`]: { status: 204 } });
    await setActivityPatrons(T, A1, [U1, U2], [U2]);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE ${P}/activities/${A1}/patrons/${U1}`]);
  });

  it("adds the new patrons and takes the old ones away in one save", async () => {
    boot({
      [`POST ${P}/activities/${A1}/patrons`]: { status: 204 },
      [`DELETE ${P}/activities/${A1}/patrons/${U1}`]: { status: 204 },
    });
    await setActivityPatrons(T, A1, [U1], [U2]);
    expect(api.callsTo(`POST ${P}/activities/${A1}/patrons`).map((c) => c.body)).toEqual([{ teacher_user_id: U2 }]);
    expect(api.callsTo(`DELETE ${P}/activities/${A1}/patrons/${U1}`)).toHaveLength(1);
  });

  it("says how many patrons were taken away when one removal is refused", async () => {
    boot({
      [`DELETE ${P}/activities/${A1}/patrons/${U1}`]: { status: 204 },
      [`DELETE ${P}/activities/${A1}/patrons/${U2}`]: refused("forbidden", 403, "Missing permission"),
    });
    await expect(setActivityPatrons(T, A1, [U1, U2], [])).rejects.toThrow("Removed 1 of 2 patrons before one failed: Missing permission");
  });

  it("counts a patron who is gone already as taken away, so that a second try can finish the rest", async () => {
    boot({
      [`DELETE ${P}/activities/${A1}/patrons/${U1}`]: refused("not_found", 404, "Activity patron not found"),
      [`DELETE ${P}/activities/${A1}/patrons/${U2}`]: { status: 204 },
      [`GET ${P}/activities/${A1}/patrons`]: patronsOf(apiPatron(U2, "Zed Odhiambo")),
    });
    await setActivityPatrons(T, A1, [U1, U2], []);
    expect(api.callsTo(`GET ${P}/activities/${A1}/patrons`)).toHaveLength(1);
  });

  it("does not hide a refusal when the patron is still listed, or when the activity itself is gone", async () => {
    boot({
      [`DELETE ${P}/activities/${A1}/patrons/${U1}`]: refused("not_found", 404, "Activity patron not found"),
      [`GET ${P}/activities/${A1}/patrons`]: patronsOf(apiPatron(U1, "David Kamau")),
    });
    await expect(setActivityPatrons(T, A1, [U1], [])).rejects.toThrow("Activity patron not found");
    api.on(`GET ${P}/activities/${A1}/patrons`, refused("not_found", 404, "Activity not found"));
    await expect(setActivityPatrons(T, A1, [U1], [])).rejects.toThrow("Activity not found");
  });

  it("says the changes went part of the way when an add and a removal are mixed and one fails", async () => {
    boot({
      [`POST ${P}/activities/${A1}/patrons`]: refused("validation_error", 400, "teacher_user_id must be an active teacher or school admin"),
      [`DELETE ${P}/activities/${A1}/patrons/${U1}`]: { status: 204 },
    });
    await expect(setActivityPatrons(T, A1, [U1], [U2])).rejects.toThrow("Changed 1 of 2 patrons before one failed: teacher_user_id must be an active teacher or school admin");
  });

  it("says how many patrons went in when one is refused", async () => {
    boot({
      [`POST ${P}/activities/${A1}/patrons`]: (call) => ((call.body as { teacher_user_id: string }).teacher_user_id === U2
        ? refused("validation_error", 400, "teacher_user_id must be an active teacher or school admin")
        : { status: 204 }),
    });
    await expect(setActivityPatrons(T, A1, [], [U1, U2])).rejects.toThrow("Added 1 of 2 patrons before one failed: teacher_user_id must be an active teacher or school admin");
  });

  it("gives the reason alone when no patron went in", async () => {
    boot({ [`POST ${P}/activities/${A1}/patrons`]: refused("not_found", 404, "Activity not found") });
    await expect(setActivityPatrons(T, A1, [], [U1])).rejects.toThrow("Activity not found");
  });

  it("adds each learner as a member with a call of its own, and none for an empty list", async () => {
    boot({ [`POST ${P}/activities/${A1}/members`]: { status: 204 } });
    await addActivityMembers(T, A1, []);
    expect(api.calls).toHaveLength(0);
    await addActivityMembers(T, A1, [L1, L2, L3]);
    expect(api.callsTo(`POST ${P}/activities/${A1}/members`).map((c) => c.body)).toEqual([{ learner_id: L1 }, { learner_id: L2 }, { learner_id: L3 }]);
  });

  it("says how many members went in when one is refused", async () => {
    boot({
      [`POST ${P}/activities/${A1}/members`]: (call) => ((call.body as { learner_id: string }).learner_id === L2
        ? refused("validation_error", 400, "learner_id must be an active learner")
        : { status: 204 }),
    });
    await expect(addActivityMembers(T, A1, [L1, L2, L3])).rejects.toThrow("Added 2 of 3 members before one failed: learner_id must be an active learner");
  });
});

describe("changing an activity", () => {
  it("sends only what is changed, trimmed names as given, and the activity's id in the path", async () => {
    boot({ [`PATCH ${P}/activities/${A1}`]: { body: { activity: apiActivity() } } });
    await updateActivity(A1, { name: "Football (girls)", category: "sport", description: "", meetingSchedule: "Thu 4pm" });
    expect(api.callsTo(`PATCH ${P}/activities/${A1}`)[0]!.body).toEqual({ name: "Football (girls)", category: "sport", description: "", meeting_schedule: "Thu 4pm" });
    expect(api.callsTo(`PATCH ${P}/activities/${A1}`)[0]!.headers["x-tenant-id"]).toBe(T);
  });

  it("lets a patron send the description and the meeting times alone", async () => {
    boot({ [`PATCH ${P}/activities/${A1}`]: { body: { activity: apiActivity() } } });
    await updateActivity(A1, { description: "New about", meetingSchedule: "Mon 5pm" });
    expect(api.callsTo(`PATCH ${P}/activities/${A1}`)[0]!.body).toEqual({ description: "New about", meeting_schedule: "Mon 5pm" });
  });

  it("closes and reopens through active", async () => {
    boot({ [`PATCH ${P}/activities/${A1}`]: { body: { activity: apiActivity() } } });
    await updateActivity(A1, { active: false });
    await updateActivity(A1, { active: true });
    expect(api.callsTo(`PATCH ${P}/activities/${A1}`).map((c) => c.body)).toEqual([{ active: false }, { active: true }]);
  });

  it("sends nothing for a change with nothing in it", async () => {
    boot({});
    await updateActivity(A1, {});
    expect(api.calls).toHaveLength(0);
  });

  it("says plainly when the new name is taken, and passes any other refusal on", async () => {
    boot({ [`PATCH ${P}/activities/${A1}`]: refused("conflict", 409, "An activity with this name already exists") });
    await expect(updateActivity(A1, { name: "Choir" })).rejects.toThrow("There's already an activity with that name.");
    api.on(`PATCH ${P}/activities/${A1}`, refused("not_found", 404, "Activity not found"));
    const err = await updateActivity(A1, { description: "x" }).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("not_found");
  });

  it("archives with DELETE: no body, and the activity's id in the path", async () => {
    boot({ [`DELETE ${P}/activities/${A1}`]: { status: 204 } });
    await deleteActivity(A1);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE ${P}/activities/${A1}`]);
    expect(api.calls[0]!.body).toBeUndefined();
  });

  it("passes on the refusal when the activity is already archived", async () => {
    boot({ [`DELETE ${P}/activities/${A1}`]: refused("not_found", 404, "Activity not found") });
    await expect(deleteActivity(A1)).rejects.toMatchObject({ code: "not_found", message: "Activity not found" });
  });
});

describe("changing a member", () => {
  it("sets a role, trimmed, with a call to the member", async () => {
    boot({ [`PATCH ${P}/activities/${A1}/members/${L1}`]: { status: 204 } });
    await setMemberRole(A1, L1, "  Captain ");
    expect(api.callsTo(`PATCH ${P}/activities/${A1}/members/${L1}`)[0]!.body).toEqual({ role: "Captain" });
  });

  it("clears a role by sending null for a blank one", async () => {
    boot({ [`PATCH ${P}/activities/${A1}/members/${L1}`]: { status: 204 } });
    await setMemberRole(A1, L1, "   ");
    expect(api.callsTo(`PATCH ${P}/activities/${A1}/members/${L1}`)[0]!.body).toEqual({ role: null });
  });

  it("refuses a role of more than 60 characters before it sends anything, and says so", async () => {
    boot({});
    await expect(setMemberRole(A1, L1, "x".repeat(61))).rejects.toThrow("Keep the role under 60 characters.");
    expect(api.calls).toHaveLength(0);
    boot({ [`PATCH ${P}/activities/${A1}/members/${L1}`]: { status: 204 } });
    await setMemberRole(A1, L1, "x".repeat(60));
    expect(api.calls).toHaveLength(1);
  });

  it("passes on a refusal for a member who is no longer there", async () => {
    boot({ [`PATCH ${P}/activities/${A1}/members/${L1}`]: refused("not_found", 404, "Activity member not found") });
    await expect(setMemberRole(A1, L1, "Captain")).rejects.toMatchObject({ code: "not_found", message: "Activity member not found" });
  });

  it("takes a member out with DELETE, and passes a refusal on", async () => {
    boot({ [`DELETE ${P}/activities/${A1}/members/${L1}`]: { status: 204 } });
    await removeActivityMember(A1, L1);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE ${P}/activities/${A1}/members/${L1}`]);
    api.on(`DELETE ${P}/activities/${A1}/members/${L1}`, refused("not_found", 404, "Activity member not found"));
    await expect(removeActivityMember(A1, L1)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("a learner's activities, for the office", () => {
  it("does not read patrons: the card needs only the activities and their members", async () => {
    boot({
      [`GET ${P}/activities`]: list("activities", [apiActivity(), apiActivity({ id: A2, name: "Choir", active: false })]),
      [`GET ${P}/activities/${A1}/members`]: list("members", [apiMember()]),
      [`GET ${P}/activities/${A2}/members`]: list("members", [apiMember({ role: "Alto" })]),
    });
    const card = await loadLearnerActivitiesForOffice(T, L1);
    expect(card.clubs.map((c) => [c.activity.name, c.activity.active, c.role])).toEqual([["Choir", false, "Alto"], ["Football (boys)", true, null]]);
    expect(api.calls.filter((c) => c.path.endsWith("/patrons"))).toHaveLength(0);
  });
});

describe("activity events on the API", () => {
  it("lists events for one activity and across all activities via GET /activities/{id}/events", async () => {
    boot({
      [`GET /v1/tenants/${T}/activities`]: list("activities", [apiActivity()]),
      [`GET /v1/tenants/${T}/activities/${A1}/events`]: {
        body: {
          events: [{
            id: "e1", activity_id: A1, title: "Inter-school Final", kind: "fixture", event_date: "2026-12-01",
            location: "Main Pitch", description: "vs Alliance", results_summary: "Won 2-1", created_at: "2026-11-20T08:00:00Z",
          }],
        },
      },
    });
    const one = await fetchActivityEvents(T, A1);
    expect(one).toMatchObject([{ id: "e1", title: "Inter-school Final", venue: "Main Pitch", score: "Won 2-1", status: "completed" }]);
    const all = await fetchActivityEvents(T);
    expect(all).toHaveLength(1);
  });
});

describe("what the API cannot do, which throws before any call", () => {
  const event: EventInput = {
    activityId: A1, title: "Final", kind: "fixture", level: null, startsAt: "2026-12-01T10:00:00Z", endsAt: null, venue: "", opponent: "",
    status: "scheduled", score: "", outcome: null, position: null, notes: "",
  };

  it.each([
    ["saving an event", () => saveActivityEvent(T, event)],
    ["deleting an event", () => deleteActivityEvent("e1")],
    ["reading participants", () => fetchEventParticipants("e1")],
    ["setting participants", () => setEventParticipants(T, "e1", [], [L1])],
    ["saving a result", () => saveParticipantResult("e1", L1, { award: null, position: 1, achievement: "" })],
    ["a term's activities", () => loadTermActivities(T, [L1], { startsOn: "2026-01-01", endsOn: "2026-04-01" })],
  ])("%s", async (_what, run) => {
    boot({});
    await expect(run()).rejects.toBeInstanceOf(NotOnApiError);
    expect(api.calls).toHaveLength(0);
  });
});

describe("activity fees (apps/api migration 185)", () => {
  const FEE = "f1111111-1111-4111-8111-111111111111";
  const noMembers = { [`GET ${P}/activities/${A1}/patrons`]: patronsOf() };

  it("maps the fee and the activity's own price, null when it has none, and leaves them out when the server sent neither", () => {
    expect(activityFromApi(apiActivity({ fee_id: FEE, price_minor: 200_000 }) as never)).toMatchObject({ feeId: FEE, priceMinor: 200_000 });
    expect(activityFromApi(apiActivity({ fee_id: FEE, price_minor: null }) as never)).toMatchObject({ feeId: FEE, priceMinor: null });
    expect(activityFromApi(apiActivity({ fee_id: null, price_minor: null }) as never)).toMatchObject({ feeId: null, priceMinor: null });
    expect(activityFromApi(apiActivity() as never)).not.toHaveProperty("feeId");
  });

  it("reads the fee and price with the list of activities", async () => {
    boot({ [`GET ${P}/activities`]: list("activities", [apiActivity({ fee_id: FEE, price_minor: 150_000 })]), ...noMembers });
    expect(await fetchActivities(T)).toMatchObject([{ id: A1, feeId: FEE, priceMinor: 150_000 }]);
  });

  it("sends the fee and price on create and on update only when they are named, and null to take them away", async () => {
    boot({ [`POST ${P}/activities`]: { status: 201, body: { activity: apiActivity({ id: A2 }) } }, [`PATCH ${P}/activities/${A1}`]: { body: { activity: apiActivity() } } });
    await createActivity(T, { name: "Karate", category: "sport", description: "", meetingSchedule: "", feeId: FEE, priceMinor: 200_000 });
    await createActivity(T, { name: "Chess", category: "club", description: "", meetingSchedule: "" });
    expect(api.callsTo(`POST ${P}/activities`).map((c) => c.body)).toEqual([
      { name: "Karate", category: "sport", description: "", meeting_schedule: "", fee_id: FEE, price_minor: 200_000 },
      { name: "Chess", category: "club", description: "", meeting_schedule: "" },
    ]);
    await updateActivity(A1, { feeId: FEE });
    await updateActivity(A1, { priceMinor: null });
    await updateActivity(A1, { feeId: null });
    await updateActivity(A1, { name: "Karate II", priceMinor: 250_000 });
    expect(api.callsTo(`PATCH ${P}/activities/${A1}`).map((c) => c.body)).toEqual([
      { fee_id: FEE }, { price_minor: null }, { fee_id: null }, { name: "Karate II", price_minor: 250_000 },
    ]);
  });

  it("keeps the plain sentence for a taken name, and says what the API said for a conflict about the fee", async () => {
    boot({ [`POST ${P}/activities`]: refused("conflict", 409, "An activity with this name already exists"), [`PATCH ${P}/activities/${A1}`]: refused("conflict", 409, "A learner of this activity is already in another activity of that fee") });
    await expect(createActivity(T, { name: "Karate", category: "sport", description: "", meetingSchedule: "" })).rejects.toThrow("There's already an activity with that name.");
    await expect(updateActivity(A1, { feeId: FEE })).rejects.toThrow("A learner of this activity is already in another activity of that fee");
    api.on(`POST ${P}/activities`, refused("conflict", 409, "That fee is archived"));
    await expect(createActivity(T, { name: "Karate", category: "sport", description: "", meetingSchedule: "", feeId: FEE })).rejects.toThrow("That fee is archived");
    api.on(`PATCH ${P}/activities/${A1}`, refused("forbidden", 403, "You need the Fees area"));
    await expect(updateActivity(A1, { feeId: FEE })).rejects.toMatchObject({ code: "forbidden", status: 403 });
  });

  it("adds a member with replace: true, and sends nothing extra without it", async () => {
    boot({ [`POST ${P}/activities/${A1}/members`]: { status: 204 } });
    await addActivityMembers(T, A1, [L1]);
    await addActivityMembers(T, A1, [L2], { replace: true });
    await addActivityMembers(T, A1, [L3], { replace: false });
    expect(api.callsTo(`POST ${P}/activities/${A1}/members`).map((c) => c.body)).toEqual([{ learner_id: L1 }, { learner_id: L2, replace: true }, { learner_id: L3 }]);
  });

  it("turns the 409 'already in another activity of the fee' into a typed error that names where the learner is", async () => {
    const msg = (where: string) => `This learner is already in ${where}, which is charged the same fee. Move them instead (replace: true).`;
    boot({ [`POST ${P}/activities/${A1}/members`]: refused("conflict", 409, msg("Ballet")) });
    const err = await addActivityMembers(T, A1, [L1]).catch((e: unknown) => e);
    expect(isActivityFeeConflict(err)).toBe(true);
    expect(err).toBeInstanceOf(ActivityFeeConflictError);
    expect(err).toMatchObject({
      name: "ActivityFeeConflictError", code: "activity_fee_conflict", added: 0, message: "This learner is already in Ballet, which is charged the same fee. Move them instead.",
      conflicts: [{ learnerId: L1, inActivities: "Ballet" }],
    });
    // two activities named: the API's own wording is kept as one string, names may themselves contain "and"
    api.on(`POST ${P}/activities/${A1}/members`, refused("conflict", 409, msg("Debate and Drama and Ballet")));
    expect(await addActivityMembers(T, A1, [L1]).catch((e: unknown) => e)).toMatchObject({ conflicts: [{ inActivities: "Debate and Drama and Ballet" }] });
    // the race wording names nobody
    api.on(`POST ${P}/activities/${A1}/members`, refused("conflict", 409, "This learner is already in another activity of this fee. Move them instead (replace: true)."));
    expect(await addActivityMembers(T, A1, [L1]).catch((e: unknown) => e)).toMatchObject({
      message: "This learner is already in another activity charged the same fee. Move them instead.", conflicts: [{ learnerId: L1, inActivities: null }],
    });
  });

  it("adds the others, and says how many, when some learners are already in another activity of the fee", async () => {
    boot({
      [`POST ${P}/activities/${A1}/members`]: (call) => ((call.body as { learner_id: string }).learner_id === L1
        ? { status: 204 }
        : refused("conflict", 409, "This learner is already in Ballet, which is charged the same fee. Move them instead (replace: true).")),
    });
    const err = await addActivityMembers(T, A1, [L1, L2, L3]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActivityFeeConflictError);
    expect(err).toMatchObject({
      added: 1, message: "Added 1 of 3 members. 2 of these learners are already in another activity charged the same fee. Move them instead.",
      conflicts: [{ learnerId: L2, inActivities: "Ballet" }, { learnerId: L3, inActivities: "Ballet" }],
    });
    // moving them: the same call with replace goes through
    api.on(`POST ${P}/activities/${A1}/members`, { status: 204 });
    await addActivityMembers(T, A1, [L2, L3], { replace: true });
  });

  it("keeps the old message when a failure is not the fee conflict, even next to one", async () => {
    boot({
      [`POST ${P}/activities/${A1}/members`]: (call) => {
        const id = (call.body as { learner_id: string }).learner_id;
        return id === L1 ? refused("conflict", 409, "This learner is already in Ballet, which is charged the same fee. Move them instead (replace: true).") : id === L2 ? refused("validation_error", 400, "learner_id must be an active learner") : { status: 204 };
      },
    });
    const err = await addActivityMembers(T, A1, [L1, L2, L3]).catch((e: unknown) => e);
    expect(isActivityFeeConflict(err)).toBe(false);
    expect((err as Error).message).toBe("Added 1 of 3 members before one failed: This learner is already in Ballet, which is charged the same fee. Move them instead (replace: true).");
    api.on(`POST ${P}/activities/${A1}/members`, refused("conflict", 409, "Something else conflicted"));
    expect(isActivityFeeConflict(await addActivityMembers(T, A1, [L1]).catch((e: unknown) => e))).toBe(false);
  });

  it("reads the API's wording, and only that wording", () => {
    expect(parseAlreadyInActivityOfFee("This learner is already in Ballet, which is charged the same fee. Move them instead (replace: true).")).toEqual({ inActivities: "Ballet" });
    expect(parseAlreadyInActivityOfFee("This learner is already in Ballet and Karate, which is charged the same fee. Move them instead (replace: true).")).toEqual({ inActivities: "Ballet and Karate" });
    expect(parseAlreadyInActivityOfFee("This learner is already in another activity of this fee. Move them instead (replace: true).")).toEqual({ inActivities: null });
    expect(parseAlreadyInActivityOfFee("An activity with this name already exists")).toBeUndefined();
    expect(parseAlreadyInActivityOfFee("")).toBeUndefined();
  });

  it("validateActivity passes the fee and price through when named, and checks the price", () => {
    const base = { name: " Karate ", category: "sport" as const, description: "", meetingSchedule: "" };
    expect(validateActivity({ ...base, feeId: FEE, priceMinor: 200_000 })).toEqual({ ok: true, value: { name: "Karate", category: "sport", description: "", meetingSchedule: "", feeId: FEE, priceMinor: 200_000 } });
    expect(validateActivity({ ...base, feeId: null, priceMinor: null })).toEqual({ ok: true, value: { name: "Karate", category: "sport", description: "", meetingSchedule: "", feeId: null, priceMinor: null } });
    expect(validateActivity(base)).toEqual({ ok: true, value: { name: "Karate", category: "sport", description: "", meetingSchedule: "" } });
    expect(validateActivity({ ...base, feeId: FEE, priceMinor: 0 }).ok).toBe(false);
    expect(validateActivity({ ...base, feeId: FEE, priceMinor: 150_050 }).ok).toBe(false); // whole shillings
    expect(validateActivity({ ...base, feeId: FEE, priceMinor: 1.5 }).ok).toBe(false);
    expect(validateActivity({ ...base, feeId: null, priceMinor: 200_000 }).ok).toBe(false); // a price needs a fee
    expect(validateActivity({ ...base, priceMinor: 200_000 }).ok).toBe(false);
  });
});
