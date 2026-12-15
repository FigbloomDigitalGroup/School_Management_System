import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { addSubjectsFromKicd, fetchKicdChoices, type KicdChoice } from "../kicdChoices";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { KICD_PROVENANCE_LABEL, apiAddSubjectsFromKicd, apiFetchKicdChoices, shortCodeOf, yearsOfGradeBand } from "./kicdApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U1 = "30000001-1111-4111-8111-111111111111";
const S1 = "51515151-5151-4515-8515-515151515151";
const PROV = "9e000001-1111-4111-8111-111111111111";
const E_MATH = "e0000001-1111-4111-8111-111111111111";
const E_SCI = "e0000002-1111-4111-8111-111111111111";
const E_CSL = "e0000003-1111-4111-8111-111111111111";
const E_ODD = "e0000004-1111-4111-8111-111111111111";
const A_MATH = "a0000001-1111-4111-8111-111111111111";
const A_NEW = "a0000009-1111-4111-8111-111111111111";

const P = `/v1/tenants/${T}`;
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message: string): FakeReply => ({ status, body: { error: { code, message } } });

const entry = (o: Record<string, unknown> = {}) => ({
  id: E_MATH, provenance_id: PROV, entry_kind: "learning_area", code: "kicd_pri_math", title: "Mathematics", body: null, education_level: "primary",
  grade_band: "Grade 1-6", pathway: null, parent_code: null, source_organisation: "Kenya Institute of Curriculum Development (KICD)",
  source_title: "Basic Education Curriculum Framework — Primary Learning Areas", source_uri: null, source_document_id: null,
  publication_or_version: "progressive-reference-2026-11", retrieved_at: "2026-11-21", verification_status: "unverified", known_limitations: null,
  official_catalogue: false, created_at: "2026-11-21T00:00:00Z", ...o,
});
const area = (o: Record<string, unknown> = {}) => ({
  id: A_MATH, tenantId: T, provenance_id: PROV, code: "MATH", name: "Mathematics", education_level: "primary", min_grade: null, max_grade: null,
  pathway: null, is_core: true, official_catalogue: false, created_at: "2026-01-01T00:00:00Z", ...o,
});
const provenance = (o: Record<string, unknown> = {}) => ({
  id: PROV, tenantId: T, source_kind: "school_configured", source_label: KICD_PROVENANCE_LABEL, source_uri: null, notes: null, official_catalogue: false,
  created_at: "2026-01-01T00:00:00Z", ...o,
});
const subject = (o: Record<string, unknown> = {}) => ({
  id: S1, tenantId: T, code: "MATH", name: "Mathematics", education_level: "primary", min_form_level: 1, max_form_level: 6, is_core: true, learning_area_id: null,
  active: true, archived_at: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...o,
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
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("what a reference entry says about years and codes", () => {
  it("reads the years from the grade band, or from the level when it has none", () => {
    expect(yearsOfGradeBand("PP1-PP2", "pre_primary")).toEqual({ min: 1, max: 2 });
    expect(yearsOfGradeBand("Grade 1-6", "primary")).toEqual({ min: 1, max: 6 });
    // A band narrower than its level (the upper-primary learning areas) keeps its own years.
    expect(yearsOfGradeBand("Grade 4-6", "primary")).toEqual({ min: 4, max: 6 });
    expect(yearsOfGradeBand("Grade 10-12", "senior_school")).toEqual({ min: 10, max: 12 });
    expect(yearsOfGradeBand("Grade 7", "junior_secondary")).toEqual({ min: 7, max: 7 });
    expect(yearsOfGradeBand("Grade 9-7", "junior_secondary")).toEqual({ min: 7, max: 9 });
    expect(yearsOfGradeBand(null, "junior_secondary")).toEqual({ min: 7, max: 9 });
    expect(yearsOfGradeBand("all years", "primary")).toEqual({ min: 1, max: 6 });
  });

  it("makes a short subject code from the title", () => {
    expect(shortCodeOf("Mathematics")).toBe("MATH");
    expect(shortCodeOf("Community Service Learning")).toBe("COMM");
    expect(shortCodeOf("Mathematical Activities")).toBe("MATH");
    expect(shortCodeOf("123")).toBe("AREA");
  });
});

describe("the choices the picker offers on the API", () => {
  it("lists every page of the KICD learning-area entries as choices, with the grades and the verified flag", async () => {
    boot({
      [`GET ${P}/curriculum-reference`]: (call) =>
        call.query.get("cursor") === "next"
          ? list("entries", [entry({ id: E_CSL, code: "kicd_ss_csl", title: "Community Service Learning", education_level: "senior_school", grade_band: "Grade 10-12", verification_status: "verified" })])
          : list("entries", [
            entry(),
            entry({ id: E_ODD, code: "kicd_pri_science_tech", title: "Science and Technology", grade_band: "Grade 4-6" }),
            entry({ id: E_SCI, code: "kicd_js_science", title: "Integrated Science", education_level: "junior_secondary", grade_band: "Grade 7-9" }),
          ], "next"),
      [`GET ${P}/learning-areas`]: list("learning_areas", []),
    });
    const choices = await apiFetchKicdChoices();
    expect(api.callsTo(`GET ${P}/curriculum-reference`)[0]!.query.get("entryKind")).toBe("learning_area");
    expect(choices.map((c) => [c.name, c.code, c.level, c.min_grade, c.max_grade, c.verified_at !== null])).toEqual([
      ["Mathematics", "MATH", "primary", 1, 6, false],
      ["Science and Technology", "SCIE", "primary", 4, 6, false],
      ["Integrated Science", "INTE", "junior_secondary", 7, 9, false],
      ["Community Service Learning", "COMM", "senior_school", 10, 12, true],
    ]);
    expect(choices[0]).toMatchObject({ id: E_MATH, referenceCode: "kicd_pri_math", is_core: true, pathway: null, schoolAreaId: null });
  });

  it("leaves out an entry with no level the school could run", async () => {
    boot({
      [`GET ${P}/curriculum-reference`]: list("entries", [entry(), entry({ id: E_ODD, code: "x", title: "Odd", education_level: null }), entry({ id: E_SCI, title: "Odd two", education_level: "university" })]),
      [`GET ${P}/learning-areas`]: list("learning_areas", []),
    });
    expect((await apiFetchKicdChoices()).map((c) => c.name)).toEqual(["Mathematics"]);
  });

  it("says which choices the school already has a learning area for: by the entry's code, else by name and level", async () => {
    boot({
      [`GET ${P}/curriculum-reference`]: list("entries", [
        entry(),
        entry({ id: E_SCI, code: "kicd_js_science", title: "Integrated Science", education_level: "junior_secondary", grade_band: "Grade 7-9" }),
        entry({ id: E_CSL, code: "kicd_ss_csl", title: "Community Service Learning", education_level: "senior_school", grade_band: "Grade 10-12" }),
      ]),
      [`GET ${P}/learning-areas`]: list("learning_areas", [
        area({ id: A_MATH, code: "kicd_pri_math" }),
        area({ id: A_NEW, code: "SCI", name: " integrated science ", education_level: "junior_secondary" }),
        area({ id: "a0000007-1111-4111-8111-111111111111", code: "CSL", name: "Community Service Learning", education_level: "primary" }),
      ]),
    });
    const byName = Object.fromEntries((await apiFetchKicdChoices()).map((c) => [c.name, c.schoolAreaId]));
    expect(byName).toEqual({ Mathematics: A_MATH, "Integrated Science": A_NEW, "Community Service Learning": null });
  });

  it("is the list `fetchKicdChoices` gives on the API build", async () => {
    boot({ [`GET ${P}/curriculum-reference`]: list("entries", [entry()]), [`GET ${P}/learning-areas`]: list("learning_areas", []) });
    expect((await fetchKicdChoices()).map((c) => c.name)).toEqual(["Mathematics"]);
  });
});

describe("adding choices on the API", () => {
  const choice = (o: Partial<KicdChoice> = {}): KicdChoice => ({
    id: E_MATH, code: "MATH", name: "Mathematics", level: "primary", min_grade: 1, max_grade: 6, is_core: true, pathway: null, track: null, sort_order: 10,
    source: null, verified_at: null, schoolAreaId: null, referenceCode: "kicd_pri_math", ...o,
  });
  const item = (c: KicdChoice, code = "MATH") => ({ choice: c, subject: { name: c.name, code, isCore: c.is_core, level: c.level, minFormLevel: c.min_grade, maxFormLevel: c.max_grade } });
  const link = `PUT ${P}/subjects/${S1}/learning-area`;
  const happy = (): Record<string, FakeRoute> => ({
    [`GET ${P}/curriculum-provenance`]: list("provenance", []),
    [`POST ${P}/curriculum-provenance`]: { status: 201, body: { provenance: provenance() } },
    [`POST ${P}/learning-areas`]: { status: 201, body: { learning_area: area({ id: A_NEW }) } },
    [`POST ${P}/subjects`]: { status: 201, body: { subject: subject() } },
    [link]: { body: { subject: { id: S1, learning_area_id: A_NEW } } },
  });

  it("makes the school's learning area from the entry, then the subject, then links them", async () => {
    boot(happy());
    await apiAddSubjectsFromKicd(T, [item(choice())]);
    expect(api.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${P}/curriculum-provenance`, `POST ${P}/learning-areas`, `POST ${P}/subjects`, link,
    ]);
    expect(api.callsTo(`POST ${P}/curriculum-provenance`)[0]!.body).toEqual({ source_kind: "school_configured", source_label: KICD_PROVENANCE_LABEL });
    expect(api.callsTo(`POST ${P}/learning-areas`)[0]!.body).toEqual({
      provenance_id: PROV, code: "kicd_pri_math", name: "Mathematics", education_level: "primary", min_grade: 1, max_grade: 6, is_core: true,
    });
    expect(api.callsTo(`POST ${P}/subjects`)[0]!.body).toEqual({ code: "MATH", name: "Mathematics", is_core: true, education_level: "primary", min_form_level: 1, max_form_level: 6 });
    expect(api.callsTo(link)[0]!.body).toEqual({ learning_area_id: A_NEW });
  });

  it("sends a pathway only when the entry has one", async () => {
    boot(happy());
    await apiAddSubjectsFromKicd(T, [item(choice({ level: "senior_school", min_grade: 10, max_grade: 12, pathway: "stem" }))]);
    expect(api.callsTo(`POST ${P}/learning-areas`)[0]!.body).toMatchObject({ education_level: "senior_school", pathway: "stem" });
  });

  it("uses the school's own provenance record once for several new areas, and makes it only if it is missing", async () => {
    boot({ ...happy(), [`GET ${P}/curriculum-provenance`]: list("provenance", [provenance()]) });
    await apiAddSubjectsFromKicd(T, [item(choice()), item(choice({ id: E_SCI, name: "Integrated Science", referenceCode: "kicd_js_science" }), "INTE")]);
    expect(api.callsTo(`POST ${P}/curriculum-provenance`)).toHaveLength(0);
    expect(api.callsTo(`GET ${P}/curriculum-provenance`)).toHaveLength(1);
    expect(api.callsTo(`POST ${P}/learning-areas`)).toHaveLength(2);
    expect(api.callsTo(`POST ${P}/subjects`)).toHaveLength(2);
  });

  it("links a choice the school already has a learning area for to that area, and makes no second one", async () => {
    boot(happy());
    await apiAddSubjectsFromKicd(T, [item(choice({ schoolAreaId: A_MATH }))]);
    expect(api.callsTo(`POST ${P}/learning-areas`)).toHaveLength(0);
    expect(api.callsTo(`GET ${P}/curriculum-provenance`)).toHaveLength(0);
    expect(api.callsTo(link)[0]!.body).toEqual({ learning_area_id: A_MATH });
  });

  it("says how many were made when a later learning area is refused, and shows the API's own words when the first is", async () => {
    let n = 0;
    boot({ ...happy(), [`POST ${P}/learning-areas`]: () => (++n === 2 ? refused("conflict", 409, "A learning area with this code already exists") : { status: 201, body: { learning_area: area({ id: A_NEW }) } }) });
    await expect(apiAddSubjectsFromKicd(T, [item(choice()), item(choice({ id: E_SCI, name: "Integrated Science", referenceCode: "kicd_js_science" }), "INTE")]))
      .rejects.toThrow('1 of 2 subjects were added. "Integrated Science" was not: A learning area with this code already exists');
    n = 1;
    await expect(apiAddSubjectsFromKicd(T, [item(choice())])).rejects.toThrow("A learning area with this code already exists");
  });

  it("counts a subject whose link was refused as made, and says so", async () => {
    boot({ ...happy(), [link]: refused("not_found", 404, "Learning area not found in this school") });
    await expect(apiAddSubjectsFromKicd(T, [item(choice())])).rejects.toThrow(/^1 of 1 subjects were added\. Mathematics was added, but linking it to its learning area did not work/);
  });

  it("is what `addSubjectsFromKicd` does on the API build", async () => {
    boot(happy());
    await addSubjectsFromKicd(T, [item(choice())]);
    expect(api.callsTo(`POST ${P}/subjects`)).toHaveLength(1);
    expect(api.callsTo(link)).toHaveLength(1);
  });
});
