# Storage owner types (design note, S6 part 1)

Status: API side built and tested against a throwaway database. Nothing on the web uses it yet (part 2). S3 is still not
configured in any deployed environment; the bucket and the API's way of reaching it are prepared in code (see
"Credentials on AWS (the task role)" below and `infra/README.md`, "File storage (S3)"), not deployed.

## The flow (unchanged)

`POST /v1/tenants/{t}/storage/objects` (declare type, name, content type, size) → `PUT` the exact bytes to the presigned URL
with every header in `requiredHeaders` → `POST …/objects/{id}/complete` (the API checks the stored size and type and throws
away a mismatch) → `POST …/objects/{id}/download-url` for a short-lived link, `DELETE …/objects/{id}` to remove. Records
keep the object id, never a bucket path. The object key is made by the database (`tenants/<school>/<type>/<id>`). The
table keeps forced RLS, its `figbloom_app` tenant policy and its grants from migration 090; migration 102 only widens the
type check and adds one owner rule. A download link saves the file under the name it was sent with, also when that name has characters
S3 does not take in a header (it is then sent percent-encoded, `filename*`).

## Owner types (migration `102_storage_owner_types.sql`, code `src/modules/storage/ownerTypes.ts`)

| Type | Staff write (start, finish, delete) | Staff read (metadata, download) | Also allowed | Content types, size | `owner_resource_id` |
|---|---|---|---|---|---|
| `directory_document`, `export_artifact`, `medication_authorization`, `general` | `resource.document.write` | `resource.document.read` | nobody else | standard list, 25 MiB | optional |
| `payment_proof` | `resource.finance.administer` (as `POST /finance/proofs`) | `resource.finance.read` | a parent of the learner on that invoice: start, finish own upload, read; never delete | JPEG, PNG, WebP, PDF, 10 MiB (as `POST /finance/proofs`) | required: an invoice of this school |
| `homework_attachment`, `learning_material`, `exam_paper` | `resource.academics.write` (as the homework, materials and paper endpoints) | `resource.academics.read` | nobody else | standard list, 25 MiB | optional |
| `avatar` | `resource.document.write` (People area) | `resource.document.read` | any member, for the photo naming their own user id: start, finish own upload, read, delete | JPEG, PNG, WebP, 5 MiB | required: a learner or a member of this school |
| `school_logo` | `resource.school_profile.write` (full administrators) | `resource.school_profile.read` | any member of the school may read it | JPEG, PNG, WebP, 5 MiB | optional |
| `expense_receipt` (migration 215) | `resource.expense.write` (as `POST /finance/expenses`) | `resource.expense.read` | nobody else | JPEG, PNG, WebP, PDF, 10 MiB | required: an expense of this school. Cancelled, or with five receipts already, it takes no more (409); cancelled, it keeps what it has (`EXPENSES.md`) |

Standard list: PDF, JPEG, PNG, WebP, CSV, plain text, JSON, XLSX, DOCX.

Rules that hold for every type:

- The school comes from the authorised request (path + session or `X-Tenant-Id`), never from the body, and every read is
  filtered by school and by RLS. A school B administrator gets 403 naming school A, and 404 for school A's object ids in
  their own school.
- "A member" means a live membership of this school. An organisation administrator without a delegation is not one.
- A family path is checked live on every call (`family_my_children()`): a revoked link closes it at once.
- A caller with no staff permission for the action gets the same 403 for a missing object and for someone else's object,
  so object ids cannot be probed. Staff get 404 for a missing object, as before.
- `owner_resource_id` cannot change after creation (trigger from 090), and the database refuses a payment proof, an avatar or an expense
  receipt without one (`storage_objects_owner_id_required_chk`).
- The OpenAPI `x-figbloom-permissions` still lists `resource.document.*` (true for the sample request the RBAC matrix
  sends); each operation's `description` states the per-type rules.

## Credentials on AWS (the task role)

The S3 provider is hand-written SigV4 (`src/modules/storage/storageProvider.ts`, no SDK). It chooses its credentials like this:

1. `S3_BUCKET`, `S3_REGION` and **both** `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` set: those static keys (plus
   `S3_SESSION_TOKEN` if given), exactly as before. They win over everything below. This is for a local MinIO or a test
   bucket.
2. `S3_BUCKET` and `S3_REGION` set, **neither** key set, and the container credentials endpoint present
   (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, which ECS puts in every container, read as `http://169.254.170.2` + the
   path; or `AWS_CONTAINER_CREDENTIALS_FULL_URI` with `AWS_CONTAINER_AUTHORIZATION_TOKEN` or `_TOKEN_FILE`; plain http is
   accepted only for loopback and the AWS agent addresses): the task role's temporary credentials
   (`src/modules/storage/taskRoleCredentials.ts`).
3. Anything else, including only one of the two keys: `not_configured`, as before (503 on the download endpoints, `upload.status`
   `not_configured` on upload start).

How the temporary credentials are used:

- Fetched with one GET (5 second limit, no redirects), kept in memory, shared by every request of the process (the provider
  is rebuilt on each call, so the cache lives in the credentials module), and fetched again when less than **5 minutes**
  remain. Callers that arrive during a refresh wait for it: one request at a time.
- Signed with the session token (`x-amz-security-token`, or `X-Amz-Security-Token` in a link).
- **A signed link never outlives its credentials.** Its lifetime is the requested one (60 to 900 seconds, as before) capped at
  what the credentials have left. Credentials with under a minute left are not used at all.
- When the endpoint fails and the held credentials are still valid, they keep being used; the endpoint is not asked again for
  5 seconds. When there is nothing usable, the operation answers `{ status: "error", code: "s3_credentials_unavailable" }`
  (new `error` variant on `StoragePresignResult`, which already existed on the put, get, head and delete results). The
  upload start, the three download-link routes (`/storage/objects/{id}/download-url`, `/reports/exports/{id}/download-url`
  and `/documents/{id}/storage-presign`) answer **503 `service_unavailable`** (Retry-After 5) with a fixed sentence; a
  worker export job fails retryably with the code. One `storage_credentials_unavailable` warning a minute is logged with an
  `error_code` (`credentials_endpoint_unreachable`, `credentials_endpoint_status`, `credentials_response_invalid`,
  `credentials_token_file_unreadable` or `credentials_expiring`).
- Credentials, tokens, keys and the endpoint's answer are never logged and never in an error: an error is its fixed code.
- Upload start answers 503 after the pending record exists; the record stays `pending_upload` and is cleaned up as abandoned
  after 24 hours like any other.

Tests: `test/storage.s3.credentials.test.ts` (a fake credentials endpoint on 127.0.0.1 and a stubbed `fetch`; no database).
The signatures of static keys are pinned to values produced by the code before this change.

IAM (`infra/lib/service-stack.ts`): the API's task role may Get, Put and Delete objects under `tenants/*` and List the bucket
(without it S3 answers 403 instead of 404 for a missing key, which `complete` turns into "could not verify" instead of 404);
the worker's may Put under `tenants/*` (it writes exports). Every key must start with `tenants/`: the older
`POST /documents/{id}/storage-presign` builds `<school id>/<document id>` and would be refused by S3 under these permissions.

## Not done here (part 2 and later)

1. Web: the API branch of `packages/shared/src/files.ts` (start, PUT with `requiredHeaders`, complete, download link,
   delete), then the pages: `admin/papers` and `teacher/exams` (`ExamPapers.tsx`), `admin/materials` and
   `teacher/materials` (`LearningMaterials.tsx`), `teacher/homework` (`Homework.tsx`). `onlineClasses` stays hidden.
2. A local S3 stand-in for browser checks (for example a MinIO container: `S3_ENDPOINT`, path-style, a bucket, keys), and
   CORS on that bucket for the web origin.
3. The web content security policy (`infra/lib/web-headers.ts`, S5) must allow the S3 origin in `connect-src` (PUT) and
   wherever downloads are shown (`img-src` for photos and the crest).
4. No record links a file yet: `homework_items`, `learning_materials`, `online_exam_papers`, `finance_payment_proofs`
   (metadata only), `school_profiles.logo_object_key` (forced NULL by migration 028) and no avatar column. Each needs a
   `storage_object_id` column (same school, foreign key `(id, tenant_id)`) and the endpoint that sets it.
5. Families cannot read homework, material or exam-paper files, and plain teachers cannot reach academic files (they lack
   `resource.academics.*`, like the endpoints that create those records). Once a record links its file, read access
   should follow "may read the record", including the family reads.
6. Big videos for learning materials (the legacy bucket took up to 2 GB): not allowed here (25 MiB, no video types, single
   PUT). Needs multipart upload and a product decision.
7. A medication authorization's `supporting_document_id` does not check the object's owner type (pre-existing; staff
   only).
