# Learning materials (`admin/materials`, `teacher/materials`)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

Pages: `admin/materials` (`LearningMaterials admin`) and `teacher/materials` (`LearningMaterials`). Capability flags: `materialsCapabilities()` and `canManageMaterials()` in `packages/shared/src/capabilities.ts`. The API side is `packages/shared/src/api/materialsApi.ts`, registered in `apps/web/src/api/pages/materials.pages.tsx`. The API's own design note is `apps/api/docs/MATERIALS.md` (migration 127, PR #452).

## What works

- **List learning materials:** reads `GET /v1/tenants/{tenantId}/learning-materials` across pages (active rows only: archived ones are left out by the API) and resolves class and subject names (`listClassesOrEmpty`, `listApiSubjects`). It shows title, description preview, class, subject, added date and a **Status** column (Draft or Published). In teacher view (`teacher/materials`), `fetchMyTeachingPairs` (via `GET /staff/me` and `GET /teaching-assignments`) filters materials to classes and subjects the teacher is assigned to teach.
- **Add a material as a draft, or publish it at once:** the form offers **Save draft** and **Save and publish**. Both call `POST /learning-materials` (class, subject, title, optional description); "Save and publish" then calls `POST .../{materialId}/publish`. If the second call fails the material stays a draft, the form closes (saving again would make a second one) and the message says to press **Publish** in the list.
- **Publish and Unpublish** from the list (`POST .../{materialId}/publish` and `.../unpublish`). Unpublish asks first. Both are idempotent actions, each sent with a fresh `Idempotency-Key`. A material that is open in a stale list and was archived elsewhere answers 409 and the screen shows the API's own message.
- **Edit** title, description, class and subject (`PATCH .../{materialId}`). It never sends `url`, so a link set elsewhere is left alone. The published state is not touched; on a draft, **Save and publish** edits and then publishes.
- **Archive** replaces "Delete" (owner decision N10, default): `POST .../{materialId}/archive`. The button and the confirmation say **Archive** and that the record is kept but cannot be restored. It is one way and idempotent; there is no restore route, so the screen offers none.
- **View material details:** opens the modal with the title, class and subject eyebrow, and the full description.
- **What families see:** a parent (`parent/materials`) or learner (`student/materials`) reads `GET .../me/children/{learnerId}/materials`, which returns only **published, non-archived** rows. The page now shows the published date as "Shared" (it showed the creation date, which is wrong for a draft published days later).

### The bug this slice fixed

Since PR #452 a material made on the API build is a draft, and the web had no Publish control, so no parent or learner ever saw a new material. Reproduced on a throwaway API before any change: a teacher created a material through the shipped screen (it showed no Status column and no Publish button) and the parent's Learning materials page said "Nothing shared yet"; the same material appeared for the parent after a raw `POST .../publish`. The same shape as exam papers (W0.1, PR #439).

## What is hidden and why

| Hidden on the API build | Why |
|---|---|
| Adding, editing, publishing and archiving materials for a teacher without the Academics area (`teacher/materials`). The page lists the materials of their classes, and those shared with every class, read only (`GET /me/teaching/learning-materials`) | create, edit, publish, unpublish and archive need `resource.academics.write` (school administrators and holders of the Academics area); whether a teacher may post for the class and subject they are assigned is the owner's decision (`apps/api/docs/TEACHER-READS.md`, item 5) |
| File uploads (`Upload a file`, the file player) and `filesAndLinks` | the API stores no file bytes: no object-storage bucket is configured yet (roadmap F3) |
| External links (`Paste a link`) | migration 127 added an optional HTTPS `url` column, but this slice adds no link field to the form (see the follow-up below). `filesAndLinks` stays `false` |
| Changing or removing a link already on a material | no screen sends `url`; a material that has one shows the link read-only in the edit form with "Links can't be changed on the new system yet" |
| Restoring an archived material | the API has no restore route (archive is one way) |

**Possible follow-up (not in this slice):** a link field. The API already stores and returns `url` (create, `PATCH`, the teacher list and the family read), the web already has `validateLink`, `kindForLink`, `parseEmbed` and the `MediaPlayer`. It would need a `links` flag split from `filesAndLinks`, a link box on the create and edit forms, and the family pages to show the link (they ignore `url` today, and say "Files cannot be opened here yet").

## How the model is mapped

- `apiFetchMaterials` maps `LearningMaterial` to `MaterialRow` with `kind: "link"` when the row has a `url` and `"document"` otherwise, `filePath: null`, `publishedAt: m.published_at` (null for a draft), and falls back to `"All classes"` when `class_id` is null.
- `apiUpdateLearningMaterial`, `apiSetLearningMaterialPublished` and `apiArchiveLearningMaterial` are called by the shared `updateMaterial`, `setMaterialPublished` and `deleteMaterial` on the API build, using the open school (`activeTenantId()`), as exam papers do. Validation (class, subject, title length) runs before any request.
- `LearningMaterials` only mounts `<MediaPlayer>` when `filePath || url` is present so entries without a file render cleanly.
- On Supabase nothing changes: only the three `MATERIALS_ON_API` flags moved; `MATERIALS_ON_SUPABASE` and the Supabase code paths are untouched.

## API findings (`materials-1` to `materials-4`)

- **materials-1:** *(resolved, PR #452)* `LearningMaterial` had no `url`, no draft state, no edit and no delete. It now has `url`, `published_at`, `archived_at`, `PATCH`, publish, unpublish and archive. File bytes are still out of scope (no bucket).
- **materials-2:** `GET/POST /learning-materials` and the new write routes require `resource.academics.read` / `resource.academics.write`, which a regular teacher does not hold without the Academics area. A plain teacher reads their own classes' materials (`GET /me/teaching/learning-materials`, PR #396; the page uses it, read only) but cannot create or change one. A teacher-scoped create and edit (a teacher may only manage materials for a class and subject they teach) is not there: the API only checks the permission, not the teaching assignment, so any holder of the Academics area can change any class's materials. The web narrows the list to the teacher's own classes and subjects, but that is the screen's rule, not the server's.
- **materials-3:** a material can have **no class** (`class_id` null: "shared with every class" in `docs/TEACHER-READS.md`), and the family read for a child shows it. The web form requires a class and a subject, so such a material can only be made through the API directly; editing one on the web asks for a class (the class list shows "All classes (pick one)").
- **materials-4:** a teacher with only the Academics area sees **"No classes yet"** on `teacher/materials`. `apiFetchTeacherClasses` needs the staff list (`resource.staff.read`, People area) to tell which classes are theirs, and when that is refused and the person holds `resource.academics.read` it returns none (the Nov 24 fix, so the whole school is not offered). Found while testing: the browser pass gave the test teacher the People area as well. A `GET /me/teaching/classes` (or the staff list readable for one's own record) would let an Academics-area teacher manage materials. The school administrator's `admin/materials` is not affected. This also affects `teacher/homework` and `teacher/exams`.
