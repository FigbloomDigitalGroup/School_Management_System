import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import {
  FULL_MEDICAL_ACCESS, MEDICAL_HEALTH_HIDDEN, MEDICAL_LEARNERS_HIDDEN, medicalAccessNotes, medicalCapabilities, NotOnApiError,
} from "../capabilities";
import {
  fetchChildMedical,
  addVisitMedication, approveRequest, declineRequest, fetchDoses, fetchMedicalAccess, fetchMedicalStock, fetchNotifyPolicy,
  fetchOpenVisits, fetchPendingRequests, fetchSchedules, fetchUnreadMedicalNotices, fetchVisits, findMedicalLearners, logVisit,
  markMedicalNoticesRead, markVisitAttendance, openMedicalRecord, pushMedicalNotices, recordDose, requestMedication, saveNotifyPolicy,
  saveSchedule, stopSchedule, updateVisit, withdrawMedicationRequest, type SickBayVisitDraft,
} from "../medical";
import { emptyHealth, fetchStudentHealth, saveStudentHealth } from "../studentHealth";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { forgetPermissionCodes } from "./sessionApi";
import { apiOpenMedicalRecord, HIDDEN_LEARNER, resetMedicalApiCache, sickBayVisitFromApi, studentHealthFromApi } from "./medicalApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const L1 = "51111111-1111-4111-8111-111111111111";
const L2 = "52222222-2222-4222-8222-222222222222";
const V1 = "71111111-1111-4111-8111-111111111111";
const V2 = "72222222-2222-4222-8222-222222222222";
const U1 = "61111111-1111-4111-8111-111111111111";

const stamp = { created_at: "2026-11-20T08:00:00Z", updated_at: "2026-11-20T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no"): FakeReply => ({ status, body: { error: { code, message } } });

const apiVisit = (o: Record<string, unknown> = {}) => ({
  id: V1, tenant_id: T, learner_id: L1, time_in: "2026-11-24T08:00:00Z", complaint: "Headache", temperature_c: "38.5", pulse_bpm: 90,
  observations: null, assessment: null, treatment: null, outcome: null, referred_to: null, time_out: null, follow_up: null,
  attendance_mark: null, attendance_marked_at: null, logged_by: U1, row_version: 1, correction_reason: null, updated_at: "2026-11-24T08:00:00Z",
  medications: [], ...o,
});
const M1 = "81111111-1111-4111-8111-111111111111";
const ITEM = "91111111-1111-4111-8111-111111111111";
const apiMedication = (o: Record<string, unknown> = {}) => ({
  id: M1, visit_id: V1, drug: "Paracetamol", dose: "500mg", given_at: "2026-11-24T08:30:00Z", given_by: U1, inventory_item_id: null, stock_quantity: null, ...o,
});
const idempotencyKeyOf = (call: { headers: Record<string, string> }) =>
  Object.entries(call.headers).find(([k]) => k.toLowerCase() === "idempotency-key")?.[1];
const apiLearner = (o: Record<string, unknown> = {}) => ({
  id: L1, tenantId: T, admission_no: "ADM-1001", full_name: "Amina Ochieng", gender: "female", date_of_birth: "2011-03-14",
  boarding: false, active: true, archived_at: null, ...stamp, ...o,
});
const apiYear = { id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp };
const apiClass = { id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 1 East", form_level: 1, education_level: "secondary", pathway: null, stream: "East", class_teacher_staff_id: null, active: true, archived_at: null, ...stamp };
const apiMembership = (learnerId: string) => ({ id: `m-${learnerId}`, tenantId: T, learner_id: learnerId, class_id: C1, academic_year_id: YEAR, active: true, archived_at: null, ...stamp });
const apiProfile = (o: Record<string, unknown> = {}) => ({
  id: "p1", tenant_id: T, learner_id: L1, blood_group: "O+", allergies: ["Peanuts"], chronic_conditions: ["Asthma"], dietary_notes: "No pork",
  emergency_notes: "Call the mother first", row_version: 1, updated_at: "2026-11-20T08:00:00Z", ...o,
});

const draft = (o: Partial<SickBayVisitDraft> = {}): SickBayVisitDraft => ({
  student_id: L1, time_in: "2026-11-24T08:00:00.000Z", complaint: " Headache ", temperature_c: 38.5, pulse_bpm: 90, observations: "", assessment: "",
  treatment: "", outcome: null, referred_to: "", time_out: null, follow_up: "", ...o,
});

const P = `/v1/tenants/${T}`;
const H = `${P}/health`;
const classRoutes = (...learnerIds: string[]): Record<string, FakeRoute> => ({
  [`GET ${P}/academic-years`]: list("academic_years", [apiYear]),
  [`GET ${P}/classes`]: list("classes", [apiClass]),
  [`GET ${P}/class-memberships`]: (call) => list("memberships", learnerIds.filter((id) => !call.query.get("learnerId") || call.query.get("learnerId") === id).map(apiMembership)),
});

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

beforeEach(() => resetMedicalApiCache());
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("what the sick bay screen offers", () => {
  it("offers everything on Supabase and hides what the API has no endpoint for", () => {
    initBackend({ kind: "supabase" });
    expect(medicalCapabilities()).toEqual({
      visitHistory: true, closedVisitNeedsReason: false, timeInNeedsReason: false, editVisitTimeIn: true, visitMedications: true, markVisitAttendance: true,
      medicationRound: true, medicationRequests: true, reports: true, medicationCompliance: true, guardianNoticesEmitted: true, recordOpenAudited: true,
      recordOpenAuditVisibleToSchool: true,
    });
    // W2.2 and W2.3: the visit history, the visit half of the reports, the time in, the medicine given and the register mark are on;
    // the round and the compliance report are on too (the school-wide lists and the stop call exist); the requests are not.
    initBackend({ kind: "api", apiUrl: BASE });
    expect(medicalCapabilities()).toEqual({
      visitHistory: true, closedVisitNeedsReason: true, timeInNeedsReason: true, editVisitTimeIn: true, visitMedications: true, markVisitAttendance: true,
      medicationRound: true, medicationRequests: false, reports: true, medicationCompliance: true, guardianNoticesEmitted: true, recordOpenAudited: true,
      recordOpenAuditVisibleToSchool: false,
    });
  });

  it("says what is held back from someone who can open the page but not read learners or health records", () => {
    expect(medicalAccessNotes(FULL_MEDICAL_ACCESS)).toEqual([]);
    expect(medicalAccessNotes({ learners: false, healthRecords: true })).toEqual([MEDICAL_LEARNERS_HIDDEN]);
    expect(medicalAccessNotes({ learners: true, healthRecords: false })).toEqual([MEDICAL_HEALTH_HIDDEN]);
    expect(medicalAccessNotes({ learners: false, healthRecords: false })).toHaveLength(2);
  });

  it("works out access from the permissions: names need the learner read, health records the medication read", async () => {
    boot({ [`GET /v1/rbac/permissions`]: list("items", ["resource.medical.read", "resource.medical.write"]) });
    expect(await fetchMedicalAccess()).toEqual({ learners: false, healthRecords: false });
    // The permissions are reused for a few seconds, so each different answer below is read afresh.
    forgetPermissionCodes();
    api.on(`GET /v1/rbac/permissions`, list("items", ["resource.medical.read", "resource.learner.read", "resource.medication.read"]));
    expect(await fetchMedicalAccess()).toEqual({ learners: true, healthRecords: true });
    forgetPermissionCodes();
    api.on(`GET /v1/rbac/permissions`, refused("forbidden", 403));
    expect(await fetchMedicalAccess()).toEqual({ learners: false, healthRecords: false });
    forgetPermissionCodes();
    api.on(`GET /v1/rbac/permissions`, refused("internal_error", 500));
    await expect(fetchMedicalAccess()).rejects.toMatchObject({ code: "internal_error" });
  });

  it("gives full access on Supabase without asking the API", async () => {
    initBackend({ kind: "supabase" });
    expect(await fetchMedicalAccess()).toEqual(FULL_MEDICAL_ACCESS);
  });
});

describe("the board and finding a learner", () => {
  it("reads every page of open visits and gives each learner a name and a class", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: (call) => (call.query.get("cursor") === "p2"
        ? list("visits", [apiVisit({ id: V2, learner_id: L2, complaint: "Fever", temperature_c: null })])
        : list("visits", [apiVisit()], "p2")),
      [`GET ${P}/learners/${L1}`]: { body: { learner: apiLearner() } },
      [`GET ${P}/learners/${L2}`]: { body: { learner: apiLearner({ id: L2, admission_no: "ADM-1002", full_name: "Brian Mwangi" }) } },
      ...classRoutes(L1),
    });
    const visits = await fetchOpenVisits(T);
    expect(visits.map((v) => [v.id, v.student_id, v.complaint, v.temperature_c, v.students?.full_name, v.students?.admission_no, v.students?.classes?.name ?? null])).toEqual([
      [V1, L1, "Headache", 38.5, "Amina Ochieng", "ADM-1001", "Form 1 East"],
      [V2, L2, "Fever", null, "Brian Mwangi", "ADM-1002", null],
    ]);
    // a few visits cost a few calls: no list of the whole school is read
    expect(api.callsTo(`GET ${P}/learners`)).toHaveLength(0);
    expect(api.callsTo(`GET ${H}/sick-bay/board`)[0]!.query.get("limit")).toBe("200");
  });

  it("says the name is not shown when learners may not be read, and still lists the visit", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit()]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
    });
    const [v] = await fetchOpenVisits(T);
    expect(v!.students).toEqual(HIDDEN_LEARNER);
    expect(v!.student_id).toBe(L1);
  });

  it("lists nothing, and reads nothing else, when nobody is in the sick bay", async () => {
    boot({ [`GET ${H}/sick-bay/board`]: list("visits", []) });
    expect(await fetchOpenVisits(T)).toEqual([]);
    expect(api.calls).toHaveLength(1);
  });

  it("refuses the board to someone without the Medical area", async () => {
    boot({ [`GET ${H}/sick-bay/board`]: refused("forbidden", 403, "Missing permission") });
    const err = await fetchOpenVisits(T).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("forbidden");
  });

  it("searches learners with the API's own search, eight at most, with their classes", async () => {
    boot({
      [`GET ${P}/learners`]: list("learners", [apiLearner()]),
      ...classRoutes(L1),
    });
    expect(await findMedicalLearners(T, "a")).toEqual([]);
    expect(api.calls).toHaveLength(0);
    expect(await findMedicalLearners(T, " ami ")).toEqual([{ id: L1, full_name: "Amina Ochieng", admission_no: "ADM-1001", class_name: "Form 1 East" }]);
    const q = api.callsTo(`GET ${P}/learners`)[0]!.query;
    expect([q.get("q"), q.get("active"), q.get("limit"), q.get("sort")]).toEqual(["ami", "true", "8", "name"]);
  });

  it("finds learners without classes when classes may not be read, and fails for someone who may not read learners", async () => {
    boot({
      [`GET ${P}/learners`]: list("learners", [apiLearner()]),
      [`GET ${P}/academic-years`]: refused("forbidden", 403),
    });
    expect((await findMedicalLearners(T, "ami"))[0]!.class_name).toBeNull();
    api.on(`GET ${P}/learners`, refused("forbidden", 403));
    await expect(findMedicalLearners(T, "ami")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("maps a visit, keeping the temperature a number", () => {
    expect(sickBayVisitFromApi(apiVisit({ outcome: "home", referred_to: "Home" }) as never)).toMatchObject({
      id: V1, student_id: L1, temperature_c: 38.5, pulse_bpm: 90, outcome: "home", referred_to: "Home", time_out: null, visit_medications: [], students: null,
    });
  });
});

describe("logging and changing a visit", () => {
  it("logs a visit that is still being seen with one call, trimmed, at the time on the form", async () => {
    boot({ [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit({ time_in: "2026-11-24T08:00:03Z" }) } } });
    const v = await logVisit(T, draft());
    expect(api.callsTo(`POST ${H}/sick-bay/visits`)[0]!.body).toEqual({
      learner_id: L1, time_in: "2026-11-24T08:00:00.000Z", complaint: "Headache", temperature_c: 38.5, pulse_bpm: 90, observations: null, assessment: null, treatment: null,
    });
    expect(api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)).toHaveLength(0);
    expect(v.time_in).toBe("2026-11-24T08:00:03Z");
  });

  it("follows a new visit that has an outcome with a change, at the version the server gave", async () => {
    boot({
      [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit({ row_version: 1 }) } },
      [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ outcome: "home", time_out: "2026-11-24T09:00:00Z", row_version: 2 }) } },
    });
    const v = await logVisit(T, draft({ outcome: "home", time_out: "2026-11-24T09:00:00Z", follow_up: " Check tomorrow " }));
    expect(api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body).toEqual({
      row_version: 1, outcome: "home", referred_to: null, time_out: "2026-11-24T09:00:00Z", follow_up: "Check tomorrow",
    });
    expect(v).toMatchObject({ outcome: "home", time_out: "2026-11-24T09:00:00Z" });
  });

  it("never sends a time out earlier than the time the server stamped (the database refuses it)", async () => {
    boot({
      [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit({ time_in: "2026-11-24T08:00:05Z" }) } },
      [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ outcome: "home" }) } },
    });
    await logVisit(T, draft({ outcome: "home", time_out: "2026-11-24T08:00:01Z" }));
    expect((api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body as { time_out: string }).time_out).toBe("2026-11-24T08:00:05Z");
  });

  it("tells the nurse not to log it again when the visit was made but its outcome was refused", async () => {
    boot({
      [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit() } },
      [`PATCH ${H}/sick-bay/visits/${V1}`]: refused("validation_error", 400, "referred_to is required for hospital outcome"),
    });
    const err = await logVisit(T, draft({ outcome: "hospital" })).catch((e: unknown) => e);
    expect((err as Error).message).toContain("The visit was logged");
    expect((err as Error).message).toContain("referred_to is required for hospital outcome");
    expect((err as Error).message).toContain("Do not log it again");
    expect(api.callsTo(`POST ${H}/sick-bay/visits`)).toHaveLength(1);
  });

  it("asks for a learner before sending anything, and passes a refusal on", async () => {
    boot({ [`POST ${H}/sick-bay/visits`]: refused("forbidden", 403) });
    await expect(logVisit(T, draft({ student_id: null }))).rejects.toThrow("Pick the learner.");
    expect(api.calls).toHaveLength(0);
    await expect(logVisit(T, draft())).rejects.toMatchObject({ code: "forbidden" });
  });

  it("changes a visit at the version it was read at, and takes the new version from the answer", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit({ row_version: 4 })]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
      [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ row_version: 5, treatment: "Rest" }) } },
    });
    await fetchOpenVisits(T);
    const v = await updateVisit(V1, draft({ treatment: "Rest", outcome: "rest" }));
    const body = api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ row_version: 4, complaint: "Headache", treatment: "Rest", outcome: "rest", time_out: null });
    expect(v.treatment).toBe("Rest");
    await updateVisit(V1, draft());
    expect((api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[1]!.body as { row_version: number }).row_version).toBe(5);
  });

  it("leaves the version out for a visit it never read, and passes a clash on", async () => {
    boot({ [`PATCH ${H}/sick-bay/visits/${V1}`]: refused("conflict", 409, "Sick bay visit was modified by another request (row_version mismatch)") });
    await expect(updateVisit(V1, draft())).rejects.toMatchObject({ code: "conflict" });
    expect("row_version" in (api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body as object)).toBe(false);
  });
});

describe("a learner's health record", () => {
  it("reads it into the screen's shape: no blood group for 'unknown', blanks as nothing, and nothing for the details the profile has none of", async () => {
    boot({ [`GET ${H}/learners/${L1}/profile`]: { body: { profile: apiProfile({ blood_group: "unknown", dietary_notes: "  " }) } } });
    expect(await fetchStudentHealth(L1)).toMatchObject({
      student_id: L1, allergies: ["Peanuts"], medical_conditions: ["Asthma"], blood_group: null, dietary_needs: null, notes: "Call the mother first",
      medications: null, special_needs: null, doctor_name: null, emergency_phone: null,
    });
    expect(studentHealthFromApi(apiProfile() as never).blood_group).toBe("O+");
  });

  it("reads the medicines, support needs, family doctor and emergency contact the profile holds", async () => {
    boot({
      [`GET ${H}/learners/${L1}/profile`]: {
        body: {
          profile: apiProfile({
            medications: "Salbutamol", special_needs: "Front seat", doctor_name: "Dr Njeri", doctor_phone: "0711", emergency_name: "Grace Ochieng",
            emergency_relationship: "Mother", emergency_phone: "0712",
          }),
        },
      },
    });
    expect(await fetchStudentHealth(L1)).toMatchObject({
      medications: "Salbutamol", special_needs: "Front seat", doctor_name: "Dr Njeri", doctor_phone: "0711", emergency_name: "Grace Ochieng",
      emergency_relationship: "Mother", emergency_phone: "0712",
    });
  });

  it("answers nothing when there is no record or the person may not read it", async () => {
    boot({ [`GET ${H}/learners/${L1}/profile`]: { body: { profile: null } } });
    expect(await fetchStudentHealth(L1)).toBeNull();
    api.on(`GET ${H}/learners/${L1}/profile`, refused("forbidden", 403));
    expect(await fetchStudentHealth(L1)).toBeNull();
    api.on(`GET ${H}/learners/${L1}/profile`, refused("internal_error", 500));
    await expect(fetchStudentHealth(L1)).rejects.toMatchObject({ code: "internal_error" });
  });

  it("saves what the API holds, sending cleared fields as empty text so the old value does not stay", async () => {
    boot({ [`PUT ${H}/learners/${L1}/profile`]: { body: { profile: apiProfile({ blood_group: "unknown", dietary_notes: "", emergency_notes: "" }) } } });
    const saved = await saveStudentHealth(T, L1, { ...emptyHealth(), allergies: [" Peanuts ", "peanuts", "Eggs"], medical_conditions: ["Asthma"] });
    expect(api.callsTo(`PUT ${H}/learners/${L1}/profile`)[0]!.body).toEqual({
      blood_group: "unknown", allergies: ["Peanuts", "Eggs"], chronic_conditions: ["Asthma"], dietary_notes: "", emergency_notes: "",
      medications: "", special_needs: "", doctor_name: "", doctor_phone: "", emergency_name: "", emergency_relationship: "", emergency_phone: "",
    });
    expect(saved.dietary_needs).toBeNull();
    expect(saved.blood_group).toBeNull();
  });

  it("sends a blood group, diet and emergency notes as they are", async () => {
    boot({ [`PUT ${H}/learners/${L1}/profile`]: { body: { profile: apiProfile() } } });
    await saveStudentHealth(T, L1, { ...emptyHealth(), blood_group: "O+", dietary_needs: " No pork ", notes: "Call the mother first" });
    expect(api.callsTo(`PUT ${H}/learners/${L1}/profile`)[0]!.body).toMatchObject({ blood_group: "O+", dietary_notes: "No pork", emergency_notes: "Call the mother first" });
  });

  it("sends the medicines, family doctor and emergency contact too: the API holds them now, so nothing is refused", async () => {
    boot({
      [`PUT ${H}/learners/${L1}/profile`]: {
        body: { profile: apiProfile({ medications: "Salbutamol", doctor_name: "Dr Njeri", emergency_phone: "0712" }) },
      },
    });
    const saved = await saveStudentHealth(T, L1, { ...emptyHealth(), medications: " Salbutamol ", doctor_name: "Dr Njeri", emergency_phone: "0712" });
    expect(api.callsTo(`PUT ${H}/learners/${L1}/profile`)[0]!.body).toMatchObject({
      medications: "Salbutamol", doctor_name: "Dr Njeri", doctor_phone: "", emergency_phone: "0712", emergency_name: "", special_needs: "",
    });
    expect(saved).toMatchObject({ medications: "Salbutamol", doctor_name: "Dr Njeri", emergency_phone: "0712" });
  });

  it("passes a refusal to save on", async () => {
    boot({ [`PUT ${H}/learners/${L1}/profile`]: refused("forbidden", 403, "Missing permission") });
    await expect(saveStudentHealth(T, L1, emptyHealth())).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("one learner's medical record", () => {
  const now = new Date("2026-11-24T12:00:00Z");
  const mar = (id: string, outcome: string, scheduledFor: string, o: Record<string, unknown> = {}) => ({
    id, schedule_id: "s1", authorization_id: "au1", learner_id: L1, scheduled_for: scheduledFor, administered_at: outcome === "administered" ? scheduledFor : null,
    administered_by: U1, outcome, exception_reason: null, notes: null, created_at: scheduledFor, ...o,
  });

  it("gathers the health record, this learner's open visits and the last 60 days of doses, with corrections applied", async () => {
    boot({
      [`GET ${H}/learners/${L1}/profile`]: { body: { profile: apiProfile() } },
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit(), apiVisit({ id: V2, learner_id: L2 })]),
      [`GET ${H}/learners/${L1}/medications/mar`]: {
        body: {
          records: [
            mar("m1", "administered", "2026-11-23T08:00:00Z"),
            mar("m2", "refused", "2026-11-22T08:00:00Z", { exception_reason: "Said no" }),
            mar("m3", "missed", "2026-11-21T08:00:00Z", { exception_reason: "Away" }),
            mar("m4", "delayed", "2026-11-20T08:00:00Z", { administered_at: "2026-11-20T09:00:00Z" }),
            mar("m5", "held", "2026-11-19T08:00:00Z", { exception_reason: "Vomiting" }),
            mar("m6", "exception", "2026-11-18T08:00:00Z", { exception_reason: "Trip" }),
            mar("m7", "administered", "2026-08-01T08:00:00Z"),
          ],
          corrections: [
            { id: "c1", mar_id: "m3", corrected_outcome: "administered", correction_reason: "Given late", corrected_by: U1, created_at: "2026-11-21T10:00:00Z" },
            { id: "c2", mar_id: "m3", corrected_outcome: "refused", correction_reason: "Re-checked", corrected_by: U1, created_at: "2026-11-21T11:00:00Z" },
          ],
        },
      },
    });
    const record = await apiOpenMedicalRecord(L1, now);
    expect(record.health?.allergies).toEqual(["Peanuts"]);
    expect(record.visits.map((v) => v.id)).toEqual([V1]);
    expect(Object.fromEntries(record.doses.map((d) => [d.id, d.status]))).toEqual({ m1: "given", m2: "refused", m3: "refused", m4: "given" });
    expect(record.doses.every((d) => /^\d\d:\d\d$/.test(d.due_time) && /^\d{4}-\d\d-\d\d$/.test(d.due_on))).toBe(true);
    expect(record.otherDoses).toBe(2);
    expect(record.schedules).toEqual([]);
    expect(record.requests).toEqual([]);
    expect(record.doses.find((d) => d.id === "m2")!.note).toBe("Said no");
  });

  it("opens through the shared function and leaves out the parts the person may not read", async () => {
    boot({
      [`GET ${H}/learners/${L1}/profile`]: refused("forbidden", 403),
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit()]),
      [`GET ${H}/learners/${L1}/medications/mar`]: refused("forbidden", 403),
    });
    const record = await openMedicalRecord(L1);
    expect(record).toMatchObject({ health: null, doses: [], otherDoses: 0 });
    expect(record.visits).toHaveLength(1);
  });

  it("fails when the board itself cannot be read", async () => {
    boot({
      [`GET ${H}/learners/${L1}/profile`]: { body: { profile: null } },
      [`GET ${H}/sick-bay/board`]: refused("forbidden", 403),
      [`GET ${H}/learners/${L1}/medications/mar`]: { body: { records: [], corrections: [] } },
    });
    await expect(openMedicalRecord(L1)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("telling families", () => {
  it("reads and saves the policy", async () => {
    boot({
      [`GET ${H}/medical-settings`]: { body: { settings: { notify_guardians: "all", guardian_notices_available: true } } },
      [`PUT ${H}/medical-settings`]: { body: { settings: { notify_guardians: "serious", guardian_notices_available: true } } },
    });
    expect(await fetchNotifyPolicy(T)).toBe("all");
    await saveNotifyPolicy(T, "serious");
    expect(api.callsTo(`PUT ${H}/medical-settings`)[0]!.body).toEqual({ notify_guardians: "serious" });
  });

  it("passes a refusal to read or save on", async () => {
    boot({ [`GET ${H}/medical-settings`]: refused("forbidden", 403), [`PUT ${H}/medical-settings`]: refused("forbidden", 403) });
    await expect(fetchNotifyPolicy(T)).rejects.toMatchObject({ code: "forbidden" });
    await expect(saveNotifyPolicy(T, "all")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("sends no phone notices from the browser: the server does not emit them", async () => {
    boot({});
    await pushMedicalNotices(V1);
    expect(api.calls).toHaveLength(0);
  });
});

describe("visit history over a range of days", () => {
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 0, 0, 0);

  it("asks for the school days the range covers, both ends included, and reads every page, discharged visits too", async () => {
    boot({
      [`GET ${H}/sick-bay/visits`]: (call) => (call.query.get("cursor") === "p2"
        ? list("visits", [apiVisit({ id: V2, learner_id: L2, time_in: "2026-11-23T09:00:00Z", complaint: "Fever", outcome: "home", time_out: "2026-11-23T10:00:00Z", row_version: 3 })])
        : list("visits", [apiVisit()], "p2")),
      [`GET ${P}/learners/${L1}`]: { body: { learner: apiLearner() } },
      [`GET ${P}/learners/${L2}`]: { body: { learner: apiLearner({ id: L2, admission_no: "ADM-1002", full_name: "Brian Mwangi" }) } },
      ...classRoutes(L1, L2),
    });
    // Nov 18 00:00 up to (not including) Nov 25 00:00 is the seven days Nov 18 to Nov 24.
    const visits = await fetchVisits(T, day(2026, 11, 18), day(2026, 11, 25));

    const calls = api.callsTo(`GET ${H}/sick-bay/visits`);
    expect(calls).toHaveLength(2);
    expect([calls[0]!.query.get("from"), calls[0]!.query.get("to"), calls[0]!.query.get("limit")]).toEqual(["2026-11-18", "2026-11-24", "200"]);
    expect(visits.map((v) => [v.id, v.complaint, v.outcome, v.time_out, v.students?.full_name])).toEqual([
      [V1, "Headache", null, null, "Amina Ochieng"], [V2, "Fever", "home", "2026-11-23T10:00:00Z", "Brian Mwangi"],
    ]);
  });

  it("is one day when the range is today midnight to tomorrow midnight (what the board's Today list asks)", async () => {
    boot({ [`GET ${H}/sick-bay/visits`]: list("visits", []) });
    expect(await fetchVisits(T, day(2026, 11, 24), day(2026, 11, 25))).toEqual([]);
    const call = api.callsTo(`GET ${H}/sick-bay/visits`)[0]!;
    expect([call.query.get("from"), call.query.get("to")]).toEqual(["2026-11-24", "2026-11-24"]);
  });

  it("asks nothing for an empty range, and refuses more than 366 days before calling", async () => {
    boot({});
    expect(await fetchVisits(T, day(2026, 11, 24), day(2026, 11, 24))).toEqual([]);
    await expect(fetchVisits(T, day(2025, 1, 1), day(2026, 11, 25))).rejects.toThrow(/at most 366 days/);
    expect(api.calls).toHaveLength(0);
  });

  it("keeps each visit's version, so a visit opened from this list is changed at the version it was read at", async () => {
    boot({
      [`GET ${H}/sick-bay/visits`]: list("visits", [apiVisit({ row_version: 5, outcome: "home", time_out: "2026-11-24T09:00:00Z" })]),
      [`GET ${P}/learners/${L1}`]: { body: { learner: apiLearner() } },
      ...classRoutes(L1),
      [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ row_version: 6 }) } },
    });
    await fetchVisits(T, day(2026, 11, 24), day(2026, 11, 25));
    await updateVisit(V1, draft({ complaint: "Headache and cough", correction_reason: "  Added the cough  " }));
    expect(api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body).toMatchObject({ row_version: 5, complaint: "Headache and cough", correction_reason: "Added the cough" });
  });

  it("sends no correction reason for an open visit", async () => {
    boot({ [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ row_version: 2 }) } } });
    await updateVisit(V1, draft());
    expect(api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body).not.toHaveProperty("correction_reason");
  });

  it("names every learner in a short list, and only the frequent visitors (3 or more visits) in a long one", async () => {
    const many = Array.from({ length: 61 }, (_, i) => `6${String(i).padStart(7, "0")}-1111-4111-8111-111111111111`);
    const frequent = many[0]!;
    const rows = [
      ...many.map((id, i) => apiVisit({ id: `7${String(i).padStart(7, "0")}-1111-4111-8111-111111111111`, learner_id: id })),
      ...[1, 2].map((i) => apiVisit({ id: `8${String(i).padStart(7, "0")}-1111-4111-8111-111111111111`, learner_id: frequent })),
    ];
    boot({
      [`GET ${H}/sick-bay/visits`]: list("visits", rows),
      [`GET ${P}/learners/${frequent}`]: { body: { learner: apiLearner({ id: frequent, full_name: "Frequent Flyer", admission_no: "ADM-1" }) } },
      ...classRoutes(frequent),
    });
    const visits = await fetchVisits(T, day(2026, 8, 1), day(2026, 11, 25));

    expect(api.calls.filter((c) => /\/learners\/[^/]+$/.test(c.path)).map((c) => c.path)).toEqual([`${P}/learners/${frequent}`]);
    expect(visits.filter((v) => v.student_id === frequent).every((v) => v.students?.full_name === "Frequent Flyer")).toBe(true);
    expect(visits.find((v) => v.student_id === many[5])!.students).toEqual(HIDDEN_LEARNER);
  });

  it("refuses the list to someone without the Medical area, with the API's own answer", async () => {
    boot({ [`GET ${H}/sick-bay/visits`]: refused("forbidden", 403, "Missing permission") });
    const err = await fetchVisits(T, day(2026, 11, 24), day(2026, 11, 25)).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("forbidden");
  });

  it("passes on the API's own 400 for a bad range", async () => {
    boot({ [`GET ${H}/sick-bay/visits`]: refused("validation_error", 400, "from must be on or before to") });
    const err = await fetchVisits(T, day(2026, 11, 24), day(2026, 11, 25)).catch((e: unknown) => e);
    expect(isApiError(err) && err.status).toBe(400);
  });
});

describe("the visit: time in, medicine given, the stock picker and the register (W2.3)", () => {
  const hook = (adds: number, seen: string[] = []) => async (v: { id: string }) => { seen.push(v.id); return adds; };

  it("shows the medicine given at a visit, oldest first as the server sends it, on the board and in the visit lists", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit({ medications: [apiMedication(), apiMedication({ id: "82222222-2222-4222-8222-222222222222", drug: "ORS", dose: "1 sachet", inventory_item_id: ITEM, stock_quantity: 1 })] })]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
    });
    const [v] = await fetchOpenVisits(T);
    expect(v!.visit_medications).toEqual([
      { id: M1, visit_id: V1, drug: "Paracetamol", dose: "500mg", given_at: "2026-11-24T08:30:00Z", given_by: U1, inventory_item_id: null, stock_quantity: null },
      { id: "82222222-2222-4222-8222-222222222222", visit_id: V1, drug: "ORS", dose: "1 sachet", given_at: "2026-11-24T08:30:00Z", given_by: U1, inventory_item_id: ITEM, stock_quantity: 1 },
    ]);
  });

  it("adds the medicine to a new visit after it is logged and before it is closed, then closes it at the version the server gave", async () => {
    const order: string[] = [];
    boot({
      [`POST ${H}/sick-bay/visits`]: () => { order.push("create"); return { status: 201, body: { visit: apiVisit({ row_version: 1 }) } }; },
      [`POST ${H}/sick-bay/visits/${V1}/medications`]: () => { order.push("medicine"); return { status: 201, body: { medication: apiMedication() } }; },
      [`PATCH ${H}/sick-bay/visits/${V1}`]: () => { order.push("close"); return { body: { visit: apiVisit({ outcome: "home", time_out: "2026-11-24T09:00:00Z", row_version: 2, medications: [apiMedication()] }) } }; },
    });
    const seen: string[] = [];
    const v = await logVisit(T, draft({ outcome: "home", time_out: "2026-11-24T09:00:00Z" }), { beforeClose: async (visit) => {
      seen.push(visit.id);
      await addVisitMedication(T, visit.id, { drug: " Paracetamol ", dose: " 500mg ", given_at: "2026-11-24T08:30:00.000Z", inventory_item_id: null, stock_quantity: null });
      return 1;
    } });
    expect(order).toEqual(["create", "medicine", "close"]);
    expect(seen).toEqual([V1]);
    expect(api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body).toMatchObject({ row_version: 1, outcome: "home" });
    expect(v.visit_medications).toHaveLength(1);
  });

  it("reads a new visit again when the medicine was added and nothing closed it, so the screen shows it", async () => {
    boot({
      [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit() } },
      [`GET ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ medications: [apiMedication()] }) } },
    });
    const v = await logVisit(T, draft(), { beforeClose: hook(1) });
    expect(v.visit_medications).toHaveLength(1);
    expect(api.callsTo(`GET ${H}/sick-bay/visits/${V1}`)).toHaveLength(1);
  });

  it("does not read the visit again when nothing was added", async () => {
    boot({ [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit() } } });
    await logVisit(T, draft(), { beforeClose: hook(0) });
    expect(api.callsTo(`GET ${H}/sick-bay/visits/${V1}`)).toHaveLength(0);
  });

  it("says the visit was logged when a medicine is refused, closes nothing and tells the nurse not to log it again", async () => {
    boot({
      [`POST ${H}/sick-bay/visits`]: { status: 201, body: { visit: apiVisit() } },
      [`POST ${H}/sick-bay/visits/${V1}/medications`]: refused("conflict", 409, "Only 2 of Paracetamol in stock"),
    });
    const err = await logVisit(T, draft({ outcome: "home", time_out: "2026-11-24T09:00:00Z" }), { beforeClose: async (v) => {
      await addVisitMedication(T, v.id, { drug: "Paracetamol", dose: "500mg", given_at: "2026-11-24T08:30:00Z", inventory_item_id: ITEM, stock_quantity: 5 });
      return 1;
    } }).catch((e: unknown) => e);
    expect((err as Error).message).toContain("The visit was logged");
    expect((err as Error).message).toContain("Only 2 of Paracetamol in stock");
    expect((err as Error).message).toContain("Do not log it again");
    expect(api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)).toHaveLength(0);
    expect(api.callsTo(`POST ${H}/sick-bay/visits`)).toHaveLength(1);
  });

  it("adds medicine to a visit being carried on before the change that closes it", async () => {
    const order: string[] = [];
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit({ row_version: 3 })]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
      [`POST ${H}/sick-bay/visits/${V1}/medications`]: () => { order.push("medicine"); return { status: 201, body: { medication: apiMedication() } }; },
      [`PATCH ${H}/sick-bay/visits/${V1}`]: () => { order.push("close"); return { body: { visit: apiVisit({ row_version: 4, outcome: "home", time_out: "2026-11-24T09:00:00Z" }) } }; },
    });
    await fetchOpenVisits(T);
    await updateVisit(V1, draft({ outcome: "home", time_out: "2026-11-24T09:00:00Z" }), { beforeClose: async (v) => {
      await addVisitMedication(T, v.id, { drug: "Paracetamol", dose: "500mg", given_at: "2026-11-24T08:30:00Z", inventory_item_id: null, stock_quantity: null });
      return 1;
    } });
    expect(order).toEqual(["medicine", "close"]);
  });

  it("sends a medicine trimmed, with its stock line and units only when it came off stock, and a fresh idempotency key each call", async () => {
    boot({ [`POST ${H}/sick-bay/visits/${V1}/medications`]: { status: 201, body: { medication: apiMedication() } } });
    await addVisitMedication(T, V1, { drug: " Paracetamol ", dose: " 500mg ", given_at: "2026-11-24T08:30:00.000Z", inventory_item_id: ITEM, stock_quantity: 2 });
    await addVisitMedication(T, V1, { drug: "ORS", dose: "1 sachet", given_at: "2026-11-24T08:40:00.000Z", inventory_item_id: null, stock_quantity: null });
    const calls = api.callsTo(`POST ${H}/sick-bay/visits/${V1}/medications`);
    expect(calls[0]!.body).toEqual({ drug: "Paracetamol", dose: "500mg", given_at: "2026-11-24T08:30:00.000Z", inventory_item_id: ITEM, stock_quantity: 2 });
    expect(calls[1]!.body).toEqual({ drug: "ORS", dose: "1 sachet", given_at: "2026-11-24T08:40:00.000Z" });
    expect(idempotencyKeyOf(calls[0]!)).toBeTruthy();
    expect(idempotencyKeyOf(calls[1]!)).toBeTruthy();
    expect(idempotencyKeyOf(calls[0]!)).not.toBe(idempotencyKeyOf(calls[1]!));
  });

  it("passes on the API's refusals of a medicine: not enough stock, a visit that has left the sick bay, a line that is not Medical", async () => {
    for (const [status, code, message] of [[409, "conflict", "Only 1 of Paracetamol in stock"], [409, "conflict", "A discharged sick bay visit is final"], [400, "validation_error", "Pick a Medical stock line from this school's inventory"]] as const) {
      boot({ [`POST ${H}/sick-bay/visits/${V1}/medications`]: refused(code, status, message) });
      const err = await addVisitMedication(T, V1, { drug: "x", dose: "y", given_at: "2026-11-24T08:30:00Z", inventory_item_id: ITEM, stock_quantity: 1 }).catch((e: unknown) => e);
      expect(isApiError(err) && [err.status, err.code, err.message]).toEqual([status, code, message]);
    }
  });

  it("lists the Medical stock lines, every page, as the picker needs them", async () => {
    boot({
      [`GET ${H}/medical-stock`]: (call) => (call.query.get("cursor") === "p2"
        ? list("items", [{ id: "92222222-2222-4222-8222-222222222222", name: "ORS", quantity: 40, unit: "sachets" }])
        : list("items", [{ id: ITEM, name: "Paracetamol 500mg", quantity: 120, unit: "tablets" }], "p2")),
    });
    expect(await fetchMedicalStock(T)).toEqual([
      { id: ITEM, name: "Paracetamol 500mg", quantity: 120 },
      { id: "92222222-2222-4222-8222-222222222222", name: "ORS", quantity: 40 },
    ]);
    expect(api.callsTo(`GET ${H}/medical-stock`)).toHaveLength(2);
  });

  it("marks the register from a visit, and the next change to that visit goes at the version the mark left", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit({ row_version: 2, outcome: "home", time_out: "2026-11-24T09:00:00Z" })]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
      [`POST ${H}/sick-bay/visits/${V1}/attendance`]: { body: { visit: apiVisit({ row_version: 3, outcome: "home", time_out: "2026-11-24T09:00:00Z", attendance_mark: "excused", attendance_marked_at: "2026-11-24T09:05:00Z" }), register: { taken_on: "2026-11-24", sessions: ["morning"], mark: "excused" } } },
      [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ row_version: 4 }) } },
    });
    await fetchOpenVisits(T);
    await markVisitAttendance(V1, "excused");
    const call = api.callsTo(`POST ${H}/sick-bay/visits/${V1}/attendance`)[0]!;
    expect(call.body).toEqual({ mark: "excused" });
    expect(idempotencyKeyOf(call)).toBeTruthy();
    await updateVisit(V1, draft({ outcome: "home", time_out: "2026-11-24T09:00:00Z", correction_reason: "Added the follow-up" }));
    expect((api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`)[0]!.body as { row_version: number }).row_version).toBe(3);
  });

  it("passes on the API's refusal to mark the register (no class, no term, an outcome that is not sent home)", async () => {
    boot({ [`POST ${H}/sick-bay/visits/${V1}/attendance`]: refused("conflict", 409, "No term at this school covers 2026-11-24.") });
    const err = await markVisitAttendance(V1, "absent").catch((e: unknown) => e);
    expect(isApiError(err) && err.message).toBe("No term at this school covers 2026-11-24.");
  });

  it("sends a changed time in with the reason, and says nothing about the time when the nurse left it", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit({ time_in: "2026-11-24T08:00:23.456Z", row_version: 1 })]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
      [`PATCH ${H}/sick-bay/visits/${V1}`]: { body: { visit: apiVisit({ row_version: 2 }) } },
    });
    await fetchOpenVisits(T);
    // untouched: the same string the visit came with
    await updateVisit(V1, draft({ time_in: "2026-11-24T08:00:23.456Z" }));
    // the time box only has minutes: the same minute is the same time
    await updateVisit(V1, draft({ time_in: "2026-11-24T08:00:00.000Z" }));
    // changed to another minute: sent, with the reason
    await updateVisit(V1, draft({ time_in: "2026-11-24T07:45:00.000Z", correction_reason: "  Wrote the wrong time  " }));
    const bodies = api.callsTo(`PATCH ${H}/sick-bay/visits/${V1}`).map((c) => c.body as Record<string, unknown>);
    expect("time_in" in bodies[0]!).toBe(false);
    expect("time_in" in bodies[1]!).toBe(false);
    expect(bodies[2]).toMatchObject({ time_in: "2026-11-24T07:45:00.000Z", correction_reason: "Wrote the wrong time" });
  });

  it("passes on the API's refusal of a time in (no reason, in the future, after the time out)", async () => {
    boot({
      [`GET ${H}/sick-bay/board`]: list("visits", [apiVisit()]),
      [`GET ${P}/learners/${L1}`]: refused("forbidden", 403),
      [`PATCH ${H}/sick-bay/visits/${V1}`]: refused("validation_error", 400, "correction_reason (3 characters or more) is required to change time_in"),
    });
    await fetchOpenVisits(T);
    const err = await updateVisit(V1, draft({ time_in: "2026-11-24T07:00:00.000Z" })).catch((e: unknown) => e);
    expect(isApiError(err) && err.status).toBe(400);
  });
});

describe("sick bay notices to guardians (W2.4)", () => {
  const NOTICE = (o: Record<string, unknown> = {}) => ({
    id: "b1111111-1111-4111-8111-111111111111", learner_id: L1, visit_id: V1, outcome: "home", title: "Amina visited the sick bay",
    body: "Amina was seen by the school nurse at 09:30 and is being sent home. Please arrange to collect them. Open Health for the details.",
    created_at: "2026-11-24T06:31:00Z", read_at: null, ...o,
  });
  const FAMILY_HEALTH = { profile: null, sick_bay_visits: [], medication_authorizations: [], medication_schedules: [], medication_administrations: [] };

  it("shows a child's notices on the Health page, newest first as the server sends them, with the learner as the student", async () => {
    boot({
      [`GET ${P}/me/children/${L1}/health`]: { body: { health: FAMILY_HEALTH } },
      [`GET ${P}/me/children/${L1}/health/notices`]: list("notices", [NOTICE(), NOTICE({ id: "b2222222-2222-4222-8222-222222222222", outcome: "rest", read_at: "2026-11-24T07:00:00Z" })]),
    });
    const m = await fetchChildMedical(L1);
    expect(m.notices).toEqual([
      { id: "b1111111-1111-4111-8111-111111111111", student_id: L1, visit_id: V1, outcome: "home", title: "Amina visited the sick bay", body: expect.stringContaining("is being sent home"), created_at: "2026-11-24T06:31:00Z", read_at: null },
      expect.objectContaining({ outcome: "rest", read_at: "2026-11-24T07:00:00Z" }),
    ]);
    expect(api.callsTo(`GET ${P}/me/children/${L1}/health/notices`)[0]!.query.get("limit")).toBe("20");
  });

  it("shows no notices, and does not fail the page, when the notices read is refused or the API has no such route", async () => {
    boot({
      [`GET ${P}/me/children/${L1}/health`]: { body: { health: FAMILY_HEALTH } },
      [`GET ${P}/me/children/${L1}/health/notices`]: refused("not_found", 404),
    });
    expect((await fetchChildMedical(L1)).notices).toEqual([]);
  });

  it("reads the unread count across the children, and 0 when the API cannot say", async () => {
    boot({ [`GET ${P}/me/health/notices/unread-count`]: { body: { unread: 3 } } });
    expect(await fetchUnreadMedicalNotices(U1)).toBe(3);
    boot({ [`GET ${P}/me/health/notices/unread-count`]: refused("forbidden", 403) });
    expect(await fetchUnreadMedicalNotices(U1)).toBe(0);
  });

  it("marks one child's notices read with a fresh idempotency key each time, and passes a refusal on", async () => {
    boot({ [`POST ${P}/me/children/${L1}/health/notices/read`]: { body: { marked: 2 } } });
    await markMedicalNoticesRead(L1);
    await markMedicalNoticesRead(L1);
    const calls = api.callsTo(`POST ${P}/me/children/${L1}/health/notices/read`);
    expect(calls).toHaveLength(2);
    const keys = calls.map((c) => Object.entries(c.headers).find(([k]) => k.toLowerCase() === "idempotency-key")?.[1]);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
    boot({ [`POST ${P}/me/children/${L1}/health/notices/read`]: refused("not_found", 404) });
    await expect(markMedicalNoticesRead(L1)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("medication schedules, doses and stopping a schedule", () => {
  const S1 = "a1111111-1111-4111-8111-111111111111";
  const AU1 = "b1111111-1111-4111-8111-111111111111";
  const apiSchedule = (o: Record<string, unknown> = {}) => ({
    id: S1, tenant_id: T, authorization_id: AU1, learner_id: L1, schedule_times: ["08:00", "20:00"], window_minutes: 30, active: true,
    cancelled_at: null, cancelled_reason: null, created_at: "2026-11-10T08:00:00Z", ...o,
  });
  const apiAuthorization = (o: Record<string, unknown> = {}) => ({
    id: AU1, tenant_id: T, learner_id: L1, medication_name: "Salbutamol", dosage_instruction: "2 puffs", frequency_instruction: "Twice a day", route: "inhaled",
    start_date: "2026-11-01", end_date: "2026-11-30", status: "approved", guardian_consent_status: "granted", ...o,
  });

  it("reads the school's schedules with the medicine from the authorization and the learner's name and class, and keeps the ones running in the range", async () => {
    boot({
      [`GET ${H}/medications/schedules`]: list("schedules", [apiSchedule(), apiSchedule({ id: "a2222222-2222-4222-8222-222222222222", authorization_id: "b2222222-2222-4222-8222-222222222222" })]),
      [`GET ${H}/medications/authorizations`]: list("authorizations", [
        apiAuthorization(),
        apiAuthorization({ id: "b2222222-2222-4222-8222-222222222222", medication_name: "Old course", start_date: "2026-01-01", end_date: "2026-01-31" }),
      ]),
      [`GET ${P}/learners/${L1}`]: { body: { learner: apiLearner() } },
      ...classRoutes(L1),
    });
    const schedules = await fetchSchedules(T, "2026-11-01", "2026-11-30");
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      id: S1, student_id: L1, drug: "Salbutamol", dose: "2 puffs", times: ["08:00", "20:00"], starts_on: "2026-11-01", ends_on: "2026-11-30",
      stopped_at: null, notes: "Twice a day", students: { full_name: "Amina Ochieng", admission_no: "ADM-1001", classes: { name: "Form 1 East" } },
    });
    expect(api.callsTo(`GET ${H}/medications/schedules`)[0]!.query.get("limit")).toBe("200");
  });

  it("reads no schedules, and nothing else, for someone who may not read them (school administrators only)", async () => {
    boot({
      [`GET ${H}/medications/schedules`]: refused("forbidden", 403),
      [`GET ${H}/medications/authorizations`]: refused("forbidden", 403),
    });
    expect(await fetchSchedules(T, "2026-11-01", "2026-11-30")).toEqual([]);
    expect(api.calls).toHaveLength(2);
  });

  it("reads the school's doses for the range, with a correction replacing the outcome it corrects, and leaves out held and exception doses", async () => {
    const mar = (id: string, outcome: string, scheduledFor: string) => ({
      id, schedule_id: S1, authorization_id: AU1, learner_id: L1, scheduled_for: scheduledFor, administered_at: outcome === "administered" ? scheduledFor : null,
      administered_by: U1, outcome, exception_reason: null, notes: null, created_at: scheduledFor,
    });
    boot({
      [`GET ${H}/medications/administrations`]: {
        body: {
          records: [mar("m1", "administered", "2026-11-23T08:00:00Z"), mar("m2", "missed", "2026-11-22T08:00:00Z"), mar("m3", "held", "2026-11-21T08:00:00Z")],
          corrections: [{ id: "c1", mar_id: "m2", corrected_outcome: "refused", correction_reason: "Re-checked", corrected_by: U1, created_at: "2026-11-22T10:00:00Z" }],
          page: page(),
        },
      },
    });
    const doses = await fetchDoses(T, "2026-11-01", "2026-11-30");
    expect(Object.fromEntries(doses.map((d) => [d.id, d.status]))).toEqual({ m1: "given", m2: "refused" });
    const q = api.callsTo(`GET ${H}/medications/administrations`)[0]!.query;
    expect([q.get("from"), q.get("to"), q.get("limit")]).toEqual(["2026-11-01", "2026-11-30", "200"]);
  });

  it("reads no doses for someone who may not read them", async () => {
    boot({ [`GET ${H}/medications/administrations`]: refused("forbidden", 403) });
    expect(await fetchDoses(T, "2026-11-01", "2026-11-30")).toEqual([]);
  });

  it("stops a schedule with one call, and passes a refusal on", async () => {
    boot({ [`POST ${H}/medications/schedules/${S1}/stop`]: { body: { schedule: { id: S1, active: false, cancelled_at: "2026-11-24T09:00:00Z", cancelled_reason: null } } } });
    await stopSchedule(S1);
    const calls = api.callsTo(`POST ${H}/medications/schedules/${S1}/stop`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({});
    api.on(`POST ${H}/medications/schedules/${S1}/stop`, refused("forbidden", 403, "Missing permission"));
    await expect(stopSchedule(S1)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("what the API cannot do, which throws before any call", () => {
  it.each([
    ["saving a schedule", () => saveSchedule(T, {} as never)],
    ["recording a dose", () => recordDose(T, { schedule: {} as never, day: "2026-11-24", time: "08:00" }, "given")],
    ["pending medication requests", () => fetchPendingRequests(T)],
    ["approving a request", () => approveRequest("r1", { drug: "x", dose: "y", times: ["08:00"], starts_on: "2026-11-24", ends_on: null, notes: "" })],
    ["declining a request", () => declineRequest("r1", "no")],
    ["asking for medication", () => requestMedication(T, L1, {} as never, null)],
    ["withdrawing a request", () => withdrawMedicationRequest("r1")],
  ])("%s", async (_what, run) => {
    boot({});
    await expect(run()).rejects.toBeInstanceOf(NotOnApiError);
    expect(api.calls).toHaveLength(0);
  });
});
