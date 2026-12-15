import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import {
  SUBJECTS_PAGE_PROVENANCE_LABEL, apiCreateLearningAreaForSubject, apiLinkSubjectToLearningArea, apiListSchoolLearningAreas,
} from "./subjectAreasApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U1 = "30000001-1111-4111-8111-111111111111";
const SUBJ = "5b000001-1111-4111-8111-111111111111";
const AREA = "a0000001-1111-4111-8111-111111111111";
const AREA2 = "a0000002-1111-4111-8111-111111111111";
const PROV = "9e000001-1111-4111-8111-111111111111";

const P = `/v1/tenants/${T}`;
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const area = (o: Record<string, unknown> = {}) => ({
  id: AREA, tenantId: T, provenance_id: PROV, code: "MATH", name: "Mathematics", education_level: "primary", min_grade: null, max_grade: null,
  pathway: null, is_core: true, official_catalogue: false, created_at: "2026-01-01T00:00:00Z", ...o,
});
const provenance = (o: Record<string, unknown> = {}) => ({
  id: PROV, tenantId: T, source_kind: "school_configured", source_label: SUBJECTS_PAGE_PROVENANCE_LABEL, source_uri: null, notes: null, official_catalogue: false,
  created_at: "2026-01-01T00:00:00Z", ...o,
});
const subject = { id: SUBJ, code: "MATH", name: "Mathematics", level: "primary" as const, is_core: true };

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
  initBackend({ kind: "supabase" });
});

describe("apiListSchoolLearningAreas", () => {
  it("lists every page of the school's learning areas, by name, with the level the screen groups by", async () => {
    boot({
      [`GET ${P}/learning-areas`]: (call) =>
        call.query.get("cursor") === "next"
          ? list("learning_areas", [area({ id: AREA2, code: "ENG", name: "English", education_level: null })])
          : list("learning_areas", [area({ name: "Mathematics" })], "next"),
    });
    expect(await apiListSchoolLearningAreas()).toEqual([
      { id: AREA2, code: "ENG", name: "English", level: null },
      { id: AREA, code: "MATH", name: "Mathematics", level: "primary" },
    ]);
    expect(api.callsTo(`GET ${P}/learning-areas`)).toHaveLength(2);
  });

  it("lets a refusal reach the caller (Academics read)", async () => {
    boot({ [`GET ${P}/learning-areas`]: { status: 403, body: { error: { code: "forbidden", message: "Not allowed" } } } });
    const err = await apiListSchoolLearningAreas().then(() => null, (e: unknown) => e);
    expect(isApiError(err) && err.status).toBe(403);
  });
});

describe("apiLinkSubjectToLearningArea", () => {
  it("puts the area on the subject, and null unlinks it", async () => {
    boot({ [`PUT ${P}/subjects/${SUBJ}/learning-area`]: { body: { subject: { id: SUBJ, learning_area_id: AREA } } } });
    await apiLinkSubjectToLearningArea(SUBJ, AREA);
    await apiLinkSubjectToLearningArea(SUBJ, null);
    expect(api.callsTo(`PUT ${P}/subjects/${SUBJ}/learning-area`).map((c) => c.body)).toEqual([{ learning_area_id: AREA }, { learning_area_id: null }]);
  });
});

describe("apiCreateLearningAreaForSubject", () => {
  it("reuses the school's Subjects-page provenance, makes the area from the subject and links it", async () => {
    boot({
      [`GET ${P}/curriculum-provenance`]: list("provenance", [provenance({ id: "other", source_label: "Imported pack" }), provenance()]),
      [`POST ${P}/learning-areas`]: { status: 201, body: { learning_area: area() } },
      [`PUT ${P}/subjects/${SUBJ}/learning-area`]: { body: { subject: { id: SUBJ, learning_area_id: AREA } } },
    });
    const made = await apiCreateLearningAreaForSubject(subject);
    expect(made).toEqual({ id: AREA, code: "MATH", name: "Mathematics", level: "primary" });
    expect(api.callsTo(`POST ${P}/curriculum-provenance`)).toHaveLength(0);
    expect(api.callsTo(`POST ${P}/learning-areas`)[0]!.body).toEqual({
      provenance_id: PROV, code: "MATH", name: "Mathematics", education_level: "primary", is_core: true,
    });
    expect(api.callsTo(`PUT ${P}/subjects/${SUBJ}/learning-area`)[0]!.body).toEqual({ learning_area_id: AREA });
  });

  it("makes the provenance the first time, as school-configured and never official", async () => {
    boot({
      [`GET ${P}/curriculum-provenance`]: list("provenance", [provenance({ source_label: "Someone else's label" })]),
      [`POST ${P}/curriculum-provenance`]: { status: 201, body: { provenance: provenance() } },
      [`POST ${P}/learning-areas`]: { status: 201, body: { learning_area: area() } },
      [`PUT ${P}/subjects/${SUBJ}/learning-area`]: { body: { subject: { id: SUBJ, learning_area_id: AREA } } },
    });
    await apiCreateLearningAreaForSubject({ ...subject, level: null, is_core: false });
    expect(api.callsTo(`POST ${P}/curriculum-provenance`)[0]!.body).toEqual({ source_kind: "school_configured", source_label: SUBJECTS_PAGE_PROVENANCE_LABEL });
    expect(api.callsTo(`POST ${P}/learning-areas`)[0]!.body).toMatchObject({ provenance_id: PROV, education_level: null, is_core: false });
  });

  it("does not link when the area is refused (a code another area has), and says what the API said", async () => {
    boot({
      [`GET ${P}/curriculum-provenance`]: list("provenance", [provenance()]),
      [`POST ${P}/learning-areas`]: { status: 409, body: { error: { code: "conflict", message: "A learning area with this code already exists" } } },
    });
    const err = await apiCreateLearningAreaForSubject(subject).then(() => null, (e: unknown) => e);
    expect(isApiError(err) && err.status).toBe(409);
    expect(api.callsTo(`PUT ${P}/subjects/${SUBJ}/learning-area`)).toHaveLength(0);
  });

  it("says the area was made when only the link is refused, so the person picks it from the list", async () => {
    boot({
      [`GET ${P}/curriculum-provenance`]: list("provenance", [provenance()]),
      [`POST ${P}/learning-areas`]: { status: 201, body: { learning_area: area() } },
      [`PUT ${P}/subjects/${SUBJ}/learning-area`]: { status: 404, body: { error: { code: "not_found", message: "Subject not found" } } },
    });
    const err = await apiCreateLearningAreaForSubject(subject).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/learning area "Mathematics" was made, but linking Mathematics to it did not work/);
    expect((err as Error).message).toMatch(/Choose it from the list/);
  });
});
