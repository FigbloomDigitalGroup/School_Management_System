import { validateMaterial, type MaterialInput, type MaterialRow } from "../materials";
import { newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { listClassesOrEmpty } from "./feesApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { apiFetchChildren, familyTenantId } from "./parentApi";
import type { components } from "./schema";
import { listApiSubjects } from "./setupApi";
import { mayReadSchoolAcademics } from "./teachingLookups";

/**
 * Learning materials on apps/api: the API side of `materials.ts`.
 *
 * What the API gives, handled here rather than in the screens:
 *  - `GET /learning-materials` and `POST /learning-materials` store metadata only (`storage_status: "metadata_only"`):
 *    `title`, `description`, `class_id`, `subject_id`, optional HTTPS `url`, and lifecycle timestamps. There are no uploaded files.
 *  - A new material is a DRAFT (migration 127): `published_at` is null and families read only published, non-archived rows. The
 *    office or teacher makes it visible with `POST .../{materialId}/publish` and takes it back with `.../unpublish` (both
 *    idempotent, `resource.academics.write`). This adapter returns only active rows and uses `published_at` for the published date.
 *  - `PATCH .../{materialId}` edits title, description, class and subject (and the link, which no screen sends yet). It never
 *    sends `url`, so a link set elsewhere is left alone. An archived material cannot be changed or published (409).
 *  - There is no DELETE: `POST .../{materialId}/archive` keeps the record and hides it everywhere. It is one way and idempotent;
 *    there is no restore route.
 */

type ApiMaterial = components["schemas"]["LearningMaterial"];

function whenForbidden<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (isApiError(err) && err.code === "forbidden") return fallback;
    throw err;
  };
}

function mapMaterial(
  m: ApiMaterial,
  classById: ReadonlyMap<string, string>,
  subjectById: ReadonlyMap<string, string>,
): MaterialRow {
  return {
    id: m.id,
    kind: m.url ? "link" : "document",
    title: m.title,
    filePath: null,
    fileName: null,
    mimeType: null,
    sizeBytes: null,
    url: m.url ?? null,
    classId: m.class_id ?? "",
    className: (m.class_id && classById.get(m.class_id)) || "All classes",
    subjectId: m.subject_id ?? "",
    subjectName: (m.subject_id && subjectById.get(m.subject_id)) || "—",
    description: m.description ?? "",
    publishedAt: m.published_at,
    createdAt: m.created_at,
  };
}

/**
 * Lists the learning materials of the school, resolving class and subject names. A person without the Academics area (a plain teacher)
 * gets the materials of the classes they teach, and the ones shared with every class, from `GET /me/teaching/learning-materials`.
 */
export async function apiFetchMaterials(tenantId: string): Promise<MaterialRow[]> {
  const schoolWide = await mayReadSchoolAcademics(tenantId);
  const [materials, classes, subjects] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = schoolWide
        ? await apiClient().get("/v1/tenants/{tenantId}/learning-materials", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId })
        : await apiClient().get("/v1/tenants/{tenantId}/me/teaching/learning-materials", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.materials, page: r.page };
    }),
    listClassesOrEmpty(tenantId),
    listApiSubjects(tenantId, { includeArchived: true }).catch(whenForbidden([])), // archived subjects too: a material keeps its subject's name
  ]);

  const classById = new Map(classes.map((c) => [c.id, c.name]));
  const subjectById = new Map(subjects.map((s) => [s.id, s.name]));
  return materials.map((m) => mapMaterial(m, classById, subjectById));
}

/** Registers a learning material (with optional HTTPS url) on apps/api and returns its id. */
export async function apiCreateLearningMaterial(tenantId: string, input: MaterialInput & { url?: string | null }): Promise<string> {
  const checked = validateMaterial(input);
  if (!checked.ok) throw new Error(checked.message);

  const res = await apiClient().post("/v1/tenants/{tenantId}/learning-materials", {
    path: { tenantId },
    body: {
      title: checked.value.title,
      description: checked.value.description || null,
      class_id: checked.value.classId || null,
      subject_id: checked.value.subjectId || null,
      ...(input.url ? { url: input.url } : {}),
    },
    tenantId,
  });
  return res.material.id;
}

/**
 * Edits a material's title, description, class, subject and optional URL (`PATCH .../{materialId}`, `resource.academics.write`).
 */
export async function apiUpdateLearningMaterial(tenantId: string, materialId: string, input: MaterialInput & { url?: string | null }): Promise<void> {
  const checked = validateMaterial(input);
  if (!checked.ok) throw new Error(checked.message);

  await apiClient().patch("/v1/tenants/{tenantId}/learning-materials/{materialId}", {
    path: { tenantId, materialId },
    body: {
      title: checked.value.title,
      description: checked.value.description || null,
      class_id: checked.value.classId || null,
      subject_id: checked.value.subjectId || null,
      ...(input.url !== undefined ? { url: input.url } : {}),
    },
    tenantId,
  });
}

/**
 * Publishes a material to the learners of its class and their parents, or takes it back to a draft
 * (`POST .../publish` and `.../unpublish`, `resource.academics.write`). Both are idempotent: publishing a published material keeps
 * its first time. Neither works on an archived material (409).
 */
export async function apiSetLearningMaterialPublished(
  tenantId: string,
  materialId: string,
  published: boolean,
): Promise<void> {
  const call = { path: { tenantId, materialId }, tenantId, idempotencyKey: newIdempotencyKey() };
  if (published) await apiClient().post("/v1/tenants/{tenantId}/learning-materials/{materialId}/publish", call);
  else await apiClient().post("/v1/tenants/{tenantId}/learning-materials/{materialId}/unpublish", call);
}

/** Archives a material (`POST .../archive`): the record is kept but leaves every list. One way and idempotent; there is no restore. */
export async function apiArchiveLearningMaterial(tenantId: string, materialId: string): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/learning-materials/{materialId}/archive", {
    path: { tenantId, materialId },
    tenantId,
    idempotencyKey: newIdempotencyKey(),
  });
}

/**
 * A class's published materials for a learner or their parent: the API side of `fetchClassMaterials`, which the phone's Learning
 * materials screens (student and parent) and the web's student page call with a class id.
 *
 * The family read is keyed by the CHILD, not the class (`GET .../me/children/{learnerId}/materials`, the materials of the child's
 * current-year class, published and not archived, newest first, at most 200: a parent reads only their own children's, a learner their own).
 * So the class id is turned into a learner the caller may read: their own child (or, for a learner, themselves) who is in that class.
 * A class none of them is in has nothing for this caller: an empty list, and no call is made.
 * Two children of one parent in the same class read the same list, so the first is asked.
 *
 * What the API gives, handled here:
 *  - The API stores metadata only: a row is a link when it has a `url`, otherwise a document with no file to open (`filePath`,
 *    `mimeType` and `sizeBytes` are null), as `apiFetchMaterials` shows the staff the same rows.
 *  - A material with no subject is filed under "General", as the family's materials card on the web names it.
 *  - `publishedAt` is the time the teacher or office published it, `createdAt` when the draft was made; the list is sorted newest
 *    published first here too, whatever order the server answers in.
 */
export async function apiFetchClassMaterials(classId: string): Promise<MaterialRow[]> {
  const tenantId = familyTenantId();
  const child = (await apiFetchChildren()).find((c) => c.class?.id === classId);
  if (!child?.class) return [];
  const res = await apiClient().get("/v1/tenants/{tenantId}/me/children/{learnerId}/materials", {
    path: { tenantId, learnerId: child.learner_id },
    tenantId,
  });
  return res.materials
    .map((m): MaterialRow => ({
      id: m.id,
      kind: m.url ? "link" : "document",
      title: m.title,
      filePath: null,
      fileName: null,
      mimeType: null,
      sizeBytes: null,
      url: m.url ?? null,
      classId,
      className: child.class!.name,
      subjectId: m.subject?.id ?? "",
      subjectName: m.subject?.name ?? "General",
      description: m.description ?? "",
      publishedAt: m.published_at,
      createdAt: m.created_at,
    }))
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
}
