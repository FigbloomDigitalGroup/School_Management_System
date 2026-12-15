import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { NotOnApiError, canManageMaterials, materialsCapabilities } from "../capabilities";
import {
  createLearningMaterial, createMaterial, deleteMaterial, fetchClassMaterials, fetchMaterials, setMaterialPublished, updateMaterial,
} from "../materials";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { forgetOwnLearner, setApiActiveRole } from "./ownLearner";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const S1 = "s1s1s1s1-s1s1-4s1s-8s1s-s1s1s1s1s1s1";
const U1 = "30000001-1111-4111-8111-111111111111";

const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };
const year = (o: Record<string, unknown> = {}) => ({
  id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o,
});
const clsRow = (o: Record<string, unknown> = {}) => ({
  id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 2 East", form_level: 2, stream: "East",
  education_level: "secondary", class_teacher_staff_id: null, active: true, ...stamp, ...o,
});
const subRow = (o: Record<string, unknown> = {}) => ({
  id: S1, tenantId: T, code: "BIO", name: "Biology", active: true, ...stamp, ...o,
});
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

const P = `/v1/tenants/${T}`;
let api: FakeApi;

// Someone who reads the whole school's academics (a school admin) unless a test says otherwise.
const ADMIN_PERMS: FakeRoute = list("items", ["resource.academics.read", "resource.learner.read"]);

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

describe("fetchMaterials and createLearningMaterial on API", () => {
  it("lists materials across pages and resolves class and subject names", async () => {
    boot({
      [`GET ${P}/learning-materials`]: (req) => (
        req.query.get("cursor")
          ? list("materials", [
              { id: "m2", tenantId: T, title: "School revision pack", description: null, class_id: null, subject_id: null, storage_status: "metadata_only", published_at: "2026-05-01T08:00:00Z", created_at: "2026-04-30T08:00:00Z" },
            ])
          : list("materials", [
              { id: "m1", tenantId: T, title: "Photosynthesis", description: "Read ch 1", class_id: C1, subject_id: S1, storage_status: "metadata_only", published_at: "2026-05-02T08:00:00Z", created_at: "2026-05-01T08:00:00Z" },
            ], "c-1")
      ),
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow()]),
      [`GET ${P}/subjects`]: list("subjects", [subRow()]),
    });

    const rows = await fetchMaterials(T);
    expect(rows.map((r) => ({
      id: r.id, title: r.title, description: r.description, className: r.className, subjectName: r.subjectName, publishedAt: r.publishedAt,
    }))).toEqual([
      { id: "m1", title: "Photosynthesis", description: "Read ch 1", className: "Form 2 East", subjectName: "Biology", publishedAt: "2026-05-02T08:00:00Z" },
      { id: "m2", title: "School revision pack", description: "", className: "All classes", subjectName: "—", publishedAt: "2026-05-01T08:00:00Z" },
    ]);
  });

  it("reads a teacher's materials from /me/teaching when they lack the Academics area, never the school-wide list", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": list("items", ["resource.teaching.read", "tenant.read"]),
      [`GET ${P}/me/teaching/learning-materials`]: list("materials", [
        { id: "m1", tenantId: T, title: "Photosynthesis", description: "Read ch 1", class_id: C1, subject_id: S1, storage_status: "metadata_only", published_at: null, created_at: "2026-05-01T08:00:00Z" },
        { id: "m2", tenantId: T, title: "Study tips", description: null, class_id: null, subject_id: null, storage_status: "metadata_only", published_at: "2026-05-01T08:00:00Z", created_at: "2026-04-30T08:00:00Z" },
      ]),
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow()]),
      [`GET ${P}/subjects`]: list("subjects", [subRow()]),
    });

    const rows = await fetchMaterials(T);
    expect(rows.map((r) => [r.id, r.className, r.subjectName, r.publishedAt === null ? "draft" : "published"])).toEqual([
      ["m1", "Form 2 East", "Biology", "draft"],
      ["m2", "All classes", "—", "published"],
    ]);
    expect(server.callsTo(`GET ${P}/learning-materials`)).toEqual([]);
  });

  it("tolerates 403 on classes/subjects and validates + posts strict material body", async () => {
    const server = boot({
      [`GET ${P}/learning-materials`]: list("materials", [
        { id: "m1", tenantId: T, title: "Notes", description: null, class_id: C1, subject_id: S1, storage_status: "metadata_only", created_at: "2026-05-02T08:00:00Z" },
      ]),
      [`GET ${P}/academic-years`]: refused("forbidden", 403),
      [`GET ${P}/classes`]: refused("forbidden", 403),
      [`GET ${P}/subjects`]: refused("forbidden", 403),
      [`POST ${P}/learning-materials`]: {
        status: 201,
        body: { material: { id: "new-m1", tenantId: T, title: "Cell Biology", description: null, class_id: C1, subject_id: S1, storage_status: "metadata_only", created_at: "2026-05-02T08:00:00Z" } },
      },
    });

    const rows = await fetchMaterials(T);
    expect(rows[0]!.className).toBe("All classes");
    expect(rows[0]!.subjectName).toBe("—");

    const id = await createLearningMaterial(T, { classId: C1, subjectId: S1, title: "  Cell   Biology  ", description: "   " });
    expect(id).toBe("new-m1");
    expect(server.calls.find((c) => c.method === "POST")?.body).toEqual({
      title: "Cell Biology",
      description: null,
      class_id: C1,
      subject_id: S1,
    });
  });
});

describe("draft, publish, edit and archive on API", () => {
  const material = (o: Record<string, unknown> = {}) => ({
    id: "m1", tenantId: T, title: "Cell Biology", description: null, class_id: C1, subject_id: S1, url: null, storage_status: "metadata_only",
    published_at: null, archived_at: null, created_at: "2026-05-02T08:00:00Z", ...o,
  });
  const KEY = /^[A-Za-z0-9._-]{8,64}$/;

  it("reads a draft as unpublished and a row with a link as a link", async () => {
    boot({
      [`GET ${P}/learning-materials`]: list("materials", [
        material({ id: "draft" }),
        material({ id: "live", published_at: "2026-05-03T08:00:00Z", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }),
      ]),
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow()]),
      [`GET ${P}/subjects`]: list("subjects", [subRow()]),
    });
    const rows = await fetchMaterials(T);
    expect(rows.map((r) => ({ id: r.id, publishedAt: r.publishedAt, kind: r.kind, url: r.url }))).toEqual([
      { id: "draft", publishedAt: null, kind: "document", url: null },
      { id: "live", publishedAt: "2026-05-03T08:00:00Z", kind: "link", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    ]);
  });

  it("creates a draft and does not publish it until asked", async () => {
    const server = boot({
      [`POST ${P}/learning-materials`]: { status: 201, body: { material: material({ id: "new-m1" }) } },
      [`POST ${P}/learning-materials/new-m1/publish`]: { body: { material: material({ id: "new-m1", published_at: "2026-05-02T09:00:00Z" }) } },
    });

    const id = await createLearningMaterial(T, { classId: C1, subjectId: S1, title: "Cell Biology", description: "" });
    expect(id).toBe("new-m1");
    expect(server.callsTo(`POST ${P}/learning-materials/new-m1/publish`)).toHaveLength(0);

    await setMaterialPublished(id, true);
    expect(server.callsTo(`POST ${P}/learning-materials/new-m1/publish`)).toHaveLength(1);
  });

  it("publishes and unpublishes through their own routes, each with a fresh idempotency key", async () => {
    const server = boot({
      [`POST ${P}/learning-materials/m1/publish`]: { body: { material: material({ published_at: "2026-05-02T09:00:00Z" }) } },
      [`POST ${P}/learning-materials/m1/unpublish`]: { body: { material: material() } },
    });

    await setMaterialPublished("m1", true);
    await setMaterialPublished("m1", false);
    await setMaterialPublished("m1", true);

    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${P}/learning-materials/m1/publish`,
      `POST ${P}/learning-materials/m1/unpublish`,
      `POST ${P}/learning-materials/m1/publish`,
    ]);
    const keys = server.calls.map((c) => c.headers["idempotency-key"] ?? "");
    expect(keys.every((k) => KEY.test(k))).toBe(true);
    expect(new Set(keys).size).toBe(3);
    expect(server.calls.every((c) => c.headers["x-tenant-id"] === T)).toBe(true);
  });

  it("edits title, description, class and subject with PATCH, and never sends the link", async () => {
    const server = boot({ [`PATCH ${P}/learning-materials/m1`]: { body: { material: material() } } });

    await updateMaterial("m1", { classId: C1, subjectId: S1, title: "  Cell   Biology 2  ", description: "  Read ch 2  " });
    await updateMaterial("m1", { classId: C1, subjectId: S1, title: "Cell Biology 3", description: "   " });

    const bodies = server.callsTo(`PATCH ${P}/learning-materials/m1`).map((c) => c.body);
    expect(bodies).toEqual([
      { title: "Cell Biology 2", description: "Read ch 2", class_id: C1, subject_id: S1 },
      { title: "Cell Biology 3", description: null, class_id: C1, subject_id: S1 },
    ]);
    expect(bodies.every((b) => !("url" in (b as object)))).toBe(true);
  });

  it("refuses a blank title, class or subject before any request", async () => {
    const server = boot({});
    await expect(updateMaterial("m1", { classId: C1, subjectId: S1, title: "   ", description: "" })).rejects.toThrow(/title/i);
    await expect(updateMaterial("m1", { classId: "", subjectId: S1, title: "T", description: "" })).rejects.toThrow("Pick the class.");
    await expect(updateMaterial("m1", { classId: C1, subjectId: "", title: "T", description: "" })).rejects.toThrow("Pick the subject.");
    expect(server.calls).toHaveLength(0);
  });

  it("archives with POST archive (never DELETE), keeping the record, with an idempotency key", async () => {
    const server = boot({
      [`POST ${P}/learning-materials/m1/archive`]: { body: { material: material({ archived_at: "2026-05-04T08:00:00Z" }) } },
    });

    await deleteMaterial({ id: "m1", filePath: null });
    await deleteMaterial({ id: "m1", filePath: null });

    expect(server.calls.map((c) => c.method)).toEqual(["POST", "POST"]);
    expect(server.calls.every((c) => c.path === `${P}/learning-materials/m1/archive`)).toBe(true);
    expect(server.calls[0]!.headers["idempotency-key"]).toMatch(KEY);
    expect(server.calls[0]!.headers["idempotency-key"]).not.toBe(server.calls[1]!.headers["idempotency-key"]);
  });

  it("passes the API's refusal of an archived material through", async () => {
    boot({
      [`PATCH ${P}/learning-materials/m1`]: refused("conflict", 409, "Archived learning material cannot be changed"),
      [`POST ${P}/learning-materials/m1/publish`]: refused("conflict", 409, "Archived learning material cannot be published"),
      [`POST ${P}/learning-materials/m1/archive`]: refused("forbidden", 403, "no"),
    });
    await expect(updateMaterial("m1", { classId: C1, subjectId: S1, title: "T", description: "" })).rejects.toThrow("Archived learning material cannot be changed");
    await expect(setMaterialPublished("m1", true)).rejects.toThrow("Archived learning material cannot be published");
    await expect(deleteMaterial({ id: "m1", filePath: null })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("needs an open school for the calls that do not carry one", async () => {
    boot({});
    setApiActiveTenant(null);
    await expect(updateMaterial("m1", { classId: C1, subjectId: S1, title: "T", description: "" })).rejects.toThrow("No school is open.");
    await expect(setMaterialPublished("m1", true)).rejects.toThrow("No school is open.");
    await expect(deleteMaterial({ id: "m1", filePath: null })).rejects.toThrow("No school is open.");
  });
});

describe("materialsCapabilities and NotOnApiError guards", () => {
  it("reports Supabase vs API capabilities, creates a link material on the API, and still guards the Supabase-only file create", async () => {
    expect(materialsCapabilities()).toEqual({
      filesAndLinks: true, links: true, draftWorkflow: true, editMaterial: true, deleteMaterial: true,
    });

    initBackend({ kind: "api", apiUrl: BASE });
    expect(materialsCapabilities()).toEqual({
      filesAndLinks: true, draftWorkflow: true, editMaterial: true, deleteMaterial: true, links: true,
    });

    // A link goes up as one create with the url; the draft id comes back from the API.
    const server = boot({
      [`POST ${P}/learning-materials`]: { status: 201, body: { material: { id: "new-link", tenantId: T, title: "T", description: null, class_id: C1, subject_id: S1, url: "https://example.com", storage_status: "metadata_only", published_at: null, archived_at: null, created_at: "2026-05-02T08:00:00Z" } } },
    });
    expect(await createMaterial(T, { classId: C1, subjectId: S1, title: "T", description: "" }, { kind: "link", url: "https://example.com" })).toBe("new-link");
    expect(server.callsTo(`POST ${P}/learning-materials`)[0]!.body).toMatchObject({ title: "T", url: "https://example.com" });
    // A file still cannot be created this way on the API (it is attached after the draft exists); nothing is asked.
    server.calls.length = 0;
    await expect(createMaterial(T, { classId: C1, subjectId: S1, title: "T", description: "" }, { kind: "document", id: "f1", filePath: "x/y.pdf", fileName: "y.pdf", mimeType: "application/pdf", sizeBytes: 10 }))
      .rejects.toThrow(NotOnApiError);
    expect(server.calls).toHaveLength(0);
  });

  it("checks canManageMaterials on Supabase vs API", () => {
    expect(canManageMaterials([], "teacher")).toBe(true);

    initBackend({ kind: "api", apiUrl: BASE });
    // A teacher manages the materials of the class and subject they are assigned to (the API checks the assignment on every write).
    expect(canManageMaterials([], "teacher")).toBe(true);
    expect(canManageMaterials([], "parent")).toBe(false);
    expect(canManageMaterials(["academics"], "teacher")).toBe(true);
    expect(canManageMaterials([], "school_admin")).toBe(true);
  });
});

describe("fetchClassMaterials on API (a learner's or parent's class materials)", () => {
  const K1 = "a1111111-1111-4111-8111-111111111111";
  const K2 = "a2222222-2222-4222-8222-222222222222";
  const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
  const kid = (learner: string, name: string, cls: { id: string; name: string } | null) => ({
    learner_id: learner, full_name: name, admission_no: "ADM-1", boarding: false, relationship: "mother", is_primary_payer: true,
    class: cls && { ...cls, form_level: 2, stream: null, academic_year_id: YEAR },
  });
  const material = (id: string, o: Record<string, unknown> = {}) => ({
    id, title: `Notes ${id}`, description: null, subject: { id: S1, name: "Biology" }, url: null, storage_status: "metadata_only",
    created_at: "2026-11-01T08:00:00Z", published_at: "2026-11-05T09:00:00Z", ...o,
  });
  const mats = (learner: string) => `GET ${P}/me/children/${learner}/materials`;
  const ok = (body: unknown): FakeReply => ({ body });

  afterEach(() => {
    setApiActiveRole(null);
    forgetOwnLearner();
  });

  it("asks for the child who is in the class and shows the published materials newest first, links apart from documents", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina", { id: C1, name: "Form 2 East" })] }),
      [mats(K1)]: ok({ materials: [
        material("m-old", { published_at: "2026-11-02T09:00:00Z" }),
        material("m-link", { url: "https://www.youtube.com/watch?v=abc", description: "Watch it", published_at: "2026-11-09T09:00:00Z", created_at: "2026-11-01T00:00:00Z" }),
        material("m-nosubject", { subject: null, published_at: "2026-11-06T09:00:00Z" }),
      ] }),
    });
    const rows = await fetchClassMaterials(C1);
    expect(rows.map((r) => r.id)).toEqual(["m-link", "m-nosubject", "m-old"]);
    expect(rows[0]).toEqual({
      id: "m-link", kind: "link", title: "Notes m-link", filePath: null, fileName: null, mimeType: null, sizeBytes: null,
      url: "https://www.youtube.com/watch?v=abc", classId: C1, className: "Form 2 East", subjectId: S1, subjectName: "Biology",
      description: "Watch it", publishedAt: "2026-11-09T09:00:00Z", createdAt: "2026-11-01T00:00:00Z",
    });
    expect(rows[1]).toMatchObject({ kind: "document", url: null, description: "", subjectId: "", subjectName: "General" });
    expect(api.callsTo(mats(K1))).toHaveLength(1);
  });

  it("reads only the child of that class when a parent has two children in different classes", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina", { id: C1, name: "Form 2 East" }), kid(K2, "Brian", { id: C2, name: "Form 4 West" })] }),
      [mats(K1)]: ok({ materials: [material("m-1")] }),
      [mats(K2)]: ok({ materials: [material("m-2")] }),
    });
    expect((await fetchClassMaterials(C2)).map((r) => r.id)).toEqual(["m-2"]);
    expect(api.callsTo(mats(K1))).toHaveLength(0);
    expect(api.callsTo(mats(K2))).toHaveLength(1);
  });

  it("is empty, and asks for nothing, for a class none of the caller's children is in", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina", { id: C1, name: "Form 2 East" }), kid(K2, "Brian", null)] }),
      [mats(K1)]: ok({ materials: [material("m-1")] }),
    });
    expect(await fetchClassMaterials(C2)).toEqual([]);
    expect(api.callsTo(mats(K1))).toHaveLength(0);
  });

  it("serves a learner from their own record, never the parent's list of children", async () => {
    setApiActiveRole("student");
    boot({
      [`GET ${P}/me/learner`]: ok({ learner: { learner_id: K1, full_name: "Amina", admission_no: "ADM-1", boarding: false, login_id: "ST-1", class: { id: C1, name: "Form 2 East", form_level: 2, stream: null, academic_year_id: YEAR } } }),
      [mats(K1)]: ok({ materials: [material("m-1")] }),
    });
    expect((await fetchClassMaterials(C1)).map((r) => r.id)).toEqual(["m-1"]);
    expect(api.callsTo(`GET ${P}/me/children`)).toHaveLength(0);
    expect(api.callsTo(mats(K1))).toHaveLength(1);
  });

  it("fails, and does not pretend the class has nothing, when the API refuses the read", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina", { id: C1, name: "Form 2 East" })] }),
      [mats(K1)]: refused("forbidden", 403),
    });
    await expect(fetchClassMaterials(C1)).rejects.toMatchObject({ status: 403 });
  });
});
