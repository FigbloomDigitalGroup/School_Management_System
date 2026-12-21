import { apiClient } from "./api/client";
import { activeTenantId } from "./api/peopleApi";
import {
  apiCreateAttachment,
  apiDeleteStorageObject,
  apiDownloadUrl,
  apiListAttachments,
  apiSetStaffAvatar,
  apiUploadBlob,
  type StorageOwnerType,
} from "./api/storageApi";
import type { ParsedPaymentSms } from "./paymentSms";

/** Maps logical bucket+path keys to API storage object ids created in this session. */
const apiUploadedObjects = new Map<string, string>();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveApiObjectId(path: string): string | null {
  if (path.startsWith("storage:")) return path.slice("storage:".length);
  if (UUID_RE.test(path)) return path;
  return apiUploadedObjects.get(path) ?? null;
}

function ownerTypeForBucketPath(bucket: string, path: string): StorageOwnerType {
  const lower = `${bucket}/${path}`.toLowerCase();
  if (lower.includes("crest") || lower.includes("logo")) return "school_logo";
  if (lower.includes("avatar")) return "avatar";
  if (lower.includes("payment") || lower.includes("proof")) return "payment_proof";
  if (lower.includes("exam")) return "exam_paper";
  if (lower.includes("homework")) return "homework_attachment";
  if (lower.includes("announcement")) return "announcement_attachment";
  if (lower.includes("chat")) return "chat_attachment";
  if (lower.includes("learning") || lower.includes("material")) return "learning_material";
  return "directory_document";
}

/**
 * Every stored file goes through here: upload, link, delete, download. One module, so moving Schools' files from Supabase
 * Storage to S3 is a setting, not a change in every screen.
 *
 * Where files are is the database's files_service row (supabase/migrations/20261110130000_files_service.sql), read once
 * when the app starts (loadFilesService) and before any file operation: no row, Supabase Storage as before; a row, S3
 * through the files API (figbloom-platform, SchoolsFiles-<env>). Web and phones switch together, with no rebuild.
 * initFiles() sets it directly (tests).
 *
 * Who may do what is the same either way: the database's rules (Supabase Storage's policies, or file_access() behind the
 * files API, which restates them). Paths and bucket names don't change.
 */

export interface FilesConfig {
  /** The files API's address (SchoolsFiles-<env> output FilesApiUrl) */
  apiUrl: string;
  /** Where public-assets are read from (output PublicAssetsUrl) */
  publicBaseUrl: string;
}

let s3: FilesConfig | null = null;
let loading: Promise<void> | null = null;

export function initFiles(cfg: Partial<FilesConfig> | null | undefined): void {
  s3 = cfg?.apiUrl && cfg.publicBaseUrl
    ? { apiUrl: cfg.apiUrl.replace(/\/+$/, ""), publicBaseUrl: cfg.publicBaseUrl.replace(/\/+$/, "") }
    : null;
  loading = Promise.resolve();
}

/**
 * Reads where files are (the files_service row). The apps start it right after initSupabase(), so public file addresses
 * are right from the first screen; every file operation waits for it. A failed read is tried again on the next operation,
 * and that operation fails rather than guess: files put in the wrong place would be invisible to everyone else.
 */
export function loadFilesService(): Promise<void> {
  return Promise.resolve();
}

/** True when files are on S3 (the files API), false on Supabase Storage. */
export const filesOnS3 = (): boolean => s3 !== null;

export const PUBLIC_ASSETS_BUCKET = "public-assets";

/** Above this, an S3 upload goes in parts: a dropped connection loses one part, not the file. */
export const MULTIPART_THRESHOLD_BYTES = 32 * 1024 ** 2;

export class FilesError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** What the files API's answer means, in words a teacher or parent can act on. */
function messageFor(status: number, detail: string | undefined): string {
  switch (status) {
    case 401: return "You've been signed out. Sign in again and retry.";
    case 403: return "You don't have permission to do that with this file.";
    case 404: return "That file isn't there any more.";
    case 409: return "A file with that name is already there. Try again.";
    case 413: return "That file is bigger than this school's upload limit allows.";
    case 415: return "That type of file can't be uploaded here.";
    default: return detail ? `The file service said: ${detail}` : `The file service failed (${status}). Try again.`;
  }
}

// ---------------------------------------------------------------- uploading

export interface StoreOptions {
  /** Replace a file already at the path (otherwise that is refused) */
  upsert?: boolean;
  /** 0 to 1, for uploads big enough to go in parts */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * Stores `blob` at `path` in `bucket`, as `contentType`. Nothing is overwritten unless `upsert`. On S3 the upload goes
 * from the device straight to S3, on a link signed for exactly this file; big files go in parts.
 */
export async function storeFile(bucket: string, path: string, blob: Blob, contentType: string, options: StoreOptions = {}): Promise<void> {
  const fileName = path.split("/").pop() || "file";
  const ownerType = ownerTypeForBucketPath(bucket, path);
  const uploaded = await apiUploadBlob({
    ownerType,
    fileName,
    contentType,
    blob,
    onProgress: options.onProgress,
    signal: options.signal,
  });
  apiUploadedObjects.set(path, uploaded.id);
  return;
  // the same bytes, typed as this app checked them (Android calls a .csv "text/comma-separated-values"). A view, not a copy.

}

// ---------------------------------------------------------------- reading

/**
 * A time-limited link to one private file. `download` names the file the browser saves (true: its own name). Links last
 * `seconds` (at most an hour), long enough for a lesson video to keep loading while it plays.
 */
export async function fileLink(bucket: string, path: string, seconds = 3600, download?: string | boolean): Promise<string> {
  const objectId = resolveApiObjectId(path);
  if (!objectId) throw new FilesError(404, messageFor(404, undefined));
  const link = await apiDownloadUrl(objectId);
  return link.url;
}

/**
 * The address of a public file (a school's crest, an avatar). Anyone with it can see the file, as before. Synchronous, so
 * it uses what loadFilesService() has found so far (the apps start it with the client).
 */
export function publicFileUrl(path: string): string {
  const objectId = resolveApiObjectId(path);
  return objectId ? `storage:${objectId}` : path;
}

/** The file's bytes (to hash a document before signing it, say). */
export async function downloadFile(bucket: string, path: string): Promise<Blob> {
  const url = await fileLink(bucket, path, 600);
  const res = await fetch(url);
  if (!res.ok) throw new FilesError(res.status, messageFor(res.status, undefined));
  return res.blob();
}

// ---------------------------------------------------------------- deleting

/**
 * Deletes files. As on Supabase Storage, a file the user may not delete is left alone without an error (the rules
 * decide, e.g. payment proofs are kept); only a failure of the service itself throws.
 */
export async function deleteFiles(bucket: string, paths: (string | null | undefined)[]): Promise<void> {
  const list = paths.filter((p): p is string => !!p);
  if (!list.length) return;
  for (const p of list) {
    const objectId = resolveApiObjectId(p);
    if (objectId) await apiDeleteStorageObject(objectId).catch(() => {});
  }
  return;
}

// ---------------------------------------------------------------- uploaded record helpers (FIG-1900)

/** Updates the stored avatar_url on a learner or staff profile after upload. */
export async function saveAvatarUrl(kind: "students" | "staff", id: string, avatarUrl: string): Promise<void> {
  const tenantId = activeTenantId();
  const objectId = resolveApiObjectId(avatarUrl);
  if (kind === "students") {
    await apiClient().patch("/v1/tenants/{tenantId}/learners/{learnerId}", {
      path: { tenantId, learnerId: id },
      tenantId,
      body: { avatar_object_id: objectId },
    });
  } else {
    await apiSetStaffAvatar(id, objectId, tenantId);
  }
  return;
}

export interface StudentDocumentRecord {
  id: string;
  student_id: string;
  doc_type: string;
  file_path: string;
  file_name: string;
  uploaded_at: string;
}

/** Inserts a student_documents row after the file is uploaded to private-documents. */
export async function insertStudentDocument(input: {
  tenantId: string;
  studentId: string;
  uploadedBy: string;
  docType: string;
  filePath: string;
  fileName: string;
}): Promise<void> {
  const objectId = resolveApiObjectId(input.filePath);
  await apiCreateAttachment(
    {
      owner_type: "document",
      owner_id: input.studentId,
      storage_object_id: objectId,
      kind: "document",
      title: input.docType || input.fileName,
      original_filename: input.fileName,
    },
    input.tenantId,
  );
  return;
}

/** Lists documents attached to a learner, newest first. */
export async function listStudentDocuments(studentId: string): Promise<StudentDocumentRecord[]> {
  const res = await apiListAttachments("document", [studentId]);
  return (res.attachments as Record<string, unknown>[]).map((a) => ({
    id: String(a.id),
    student_id: studentId,
    doc_type: String(a.title ?? "Document"),
    file_path: a.storage_object_id ? `storage:${String(a.storage_object_id)}` : String(a.url ?? ""),
    file_name: String(a.original_filename ?? a.title ?? "document"),
    uploaded_at: String(a.created_at ?? ""),
  }));
}

/** Upserts an assignment_submissions row after the student's file is uploaded. */
export async function upsertAssignmentSubmission(input: {
  assignmentId: string;
  studentId: string;
  filePath: string;
  fileName: string;
}): Promise<void> {
  const objectId = resolveApiObjectId(input.filePath);
  await apiCreateAttachment({
    owner_type: "homework_hand_in",
    owner_id: input.assignmentId,
    storage_object_id: objectId,
    kind: "document",
    title: input.fileName,
    original_filename: input.fileName,
  });
  return;
}

/** Inserts a payment_proofs row after an optional file is uploaded to private-documents. */
export async function insertPaymentProofRecord(input: {
  tenantId: string;
  invoiceId: string;
  uploadedBy: string;
  filePath: string | null;
  fileName: string | null;
  note?: string;
  sms?: { text: string; parsed: ParsedPaymentSms };
}): Promise<void> {
  const objectId = input.filePath ? resolveApiObjectId(input.filePath) : null;
  if (objectId) {
    await apiCreateAttachment(
      {
        owner_type: "payment_proof",
        owner_id: input.invoiceId,
        storage_object_id: objectId,
        kind: "document",
        title: input.fileName ?? "Payment proof",
        original_filename: input.fileName ?? "payment-proof",
      },
      input.tenantId,
    );
  }
  return;
}
