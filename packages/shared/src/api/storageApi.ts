import { apiClient } from "./client";
import { isApiError } from "./errors";

/**
 * Files on apps/api (FIG-1907, phone M3): the flow of apps/api/docs/STORAGE-OWNER-TYPES.md.
 *
 *   1. `POST /v1/tenants/{t}/storage/objects`    declare the file (owner type, name, type, exact size) -> an object id and a
 *                                                presigned address
 *   2. PUT the exact bytes to that address with every header it names (the app does this: a browser with fetch, the phone
 *      with react-native-blob-util straight from the file, see UploadTransport)
 *   3. `POST .../objects/{id}/complete`           the API checks the stored size and type, and throws away a mismatch
 *   4. `POST .../objects/{id}/download-url`       a short-lived link, asked for when the file is needed
 *
 * Records keep the object id, never a path. NOTHING in the API takes an object id on a record yet (homework, materials,
 * exam papers, payment proofs and avatars have no `storage_object_id`: STORAGE-OWNER-TYPES.md, "Not done here" 4), which is
 * why the phone's file buttons stay hidden on the API build (capabilities.ts, A5 / FIG-1873). This file is the transport that
 * those pages will use once they can link; it is not tied to any one of them.
 */

export type StorageOwnerType =
  | "directory_document" | "export_artifact" | "medication_authorization" | "general"
  | "payment_proof" | "homework_attachment" | "homework_hand_in" | "learning_material" | "exam_paper"
  | "announcement_attachment" | "chat_attachment" | "avatar" | "school_logo" | "expense_receipt";

export interface StorageLimit {
  maxBytes: number;
  contentTypes: readonly string[];
  /** The kinds of file, in words ("a photo or a PDF"). */
  kinds: string;
}

const MIB = 1024 * 1024;
const IMAGES = ["image/jpeg", "image/png", "image/webp"] as const;
const STANDARD = [
  "application/pdf", ...IMAGES, "text/csv", "text/plain", "application/json",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

/**
 * What the API accepts per owner type (apps/api/src/modules/storage/ownerTypes.ts, OWNER_TYPE_RULES), so the phone can say "too
 * big" before it sends a byte. The server stays the authority: a limit that changes there is only wrong here until this is
 * updated, and the server's refusal still reaches the person.
 */
export const STORAGE_LIMITS: Readonly<Record<StorageOwnerType, StorageLimit>> = {
  directory_document: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  export_artifact: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  medication_authorization: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  general: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  payment_proof: { maxBytes: 10 * MIB, contentTypes: [...IMAGES, "application/pdf"], kinds: "a photo or a PDF" },
  homework_attachment: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  homework_hand_in: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  learning_material: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  exam_paper: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  announcement_attachment: { maxBytes: 25 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  chat_attachment: { maxBytes: 10 * MIB, contentTypes: STANDARD, kinds: "a PDF, a photo, a spreadsheet or a Word document" },
  avatar: { maxBytes: 5 * MIB, contentTypes: IMAGES, kinds: "a photo" },
  school_logo: { maxBytes: 5 * MIB, contentTypes: IMAGES, kinds: "a photo" },
  expense_receipt: { maxBytes: 10 * MIB, contentTypes: [...IMAGES, "application/pdf"], kinds: "a photo or a PDF" },
};

function megabytes(bytes: number): string {
  const mb = bytes / MIB;
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
}

/** The type as the API reads it: lower case, parameters dropped. */
export function normalizedContentType(contentType: string): string {
  return contentType.trim().toLowerCase().split(";")[0]!.trim();
}

function check(input: { ownerType: StorageOwnerType; contentType: string; byteSize: number }): { kind: "too_big" | "type"; message: string } | null {
  const limit = STORAGE_LIMITS[input.ownerType];
  if (!(input.byteSize > 0)) return { kind: "too_big", message: "That file is empty." };
  if (input.byteSize > limit.maxBytes) {
    const smaller = limit.contentTypes.includes("image/jpeg") && limit.maxBytes <= 10 * MIB ? " (a photo taken from further away is smaller)" : "";
    return { kind: "too_big", message: `That file is ${megabytes(input.byteSize)} MB and the most that can be sent here is ${megabytes(limit.maxBytes)} MB. Choose a smaller one${smaller}.` };
  }
  if (!limit.contentTypes.includes(normalizedContentType(input.contentType))) return { kind: "type", message: `That kind of file can't be sent here. Choose ${limit.kinds}.` };
  return null;
}

/**
 * Why this file can't be sent as this kind of upload, in words for the person holding the phone, or null. Checked BEFORE any
 * request, so a file that is too big costs no data.
 */
export function storageUploadProblem(input: { ownerType: StorageOwnerType; contentType: string; byteSize: number }): string | null {
  return check(input)?.message ?? null;
}

// ---------------------------------------------------------------- the four calls

export interface StorageObjectView {
  id: string;
  ownerType: StorageOwnerType;
  ownerId: string | null;
  fileName: string;
  contentType: string;
  byteSize: number;
  /** "pending_upload" until completed, then "available". */
  status: string;
}

interface RawObject {
  id: string;
  owner_resource_type: StorageOwnerType;
  owner_resource_id: string | null;
  original_filename: string;
  content_type: string;
  byte_size: number;
  status: string;
}

function viewOf(raw: RawObject): StorageObjectView {
  return {
    id: raw.id, ownerType: raw.owner_resource_type, ownerId: raw.owner_resource_id ?? null,
    fileName: raw.original_filename, contentType: raw.content_type, byteSize: Number(raw.byte_size), status: raw.status,
  };
}

function schoolId(tenantId: string | undefined): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("Choose a school first.");
  return id;
}

export interface StartedUpload {
  object: StorageObjectView;
  /** Where to PUT, and the headers that must go with it exactly (content-type and content-length are part of the signature). */
  url: string;
  headers: Record<string, string>;
  expiresInSeconds: number;
}

/** Declares a file and gets its presigned address. The `not_configured` answer (no storage set up on the server) is a StorageUploadError. */
export async function apiStartUpload(input: {
  tenantId?: string;
  ownerType: StorageOwnerType;
  ownerId?: string | null;
  fileName: string;
  contentType: string;
  byteSize: number;
}): Promise<StartedUpload> {
  const tenantId = schoolId(input.tenantId);
  const res = await apiClient().post("/v1/tenants/{tenantId}/storage/objects", {
    path: { tenantId },
    tenantId,
    body: {
      owner_resource_type: input.ownerType,
      ...(input.ownerId ? { owner_resource_id: input.ownerId } : {}),
      original_filename: input.fileName,
      content_type: normalizedContentType(input.contentType),
      byte_size: input.byteSize,
    },
  });
  const upload = res.upload as { status: string; url?: string; expiresInSeconds?: number; requiredHeaders?: Record<string, string> };
  if (upload.status !== "ready" || !upload.url) throw new StorageUploadError("not_configured", "Files can't be sent from this school yet. Ask the school's office.");
  return {
    object: viewOf(res.object as unknown as RawObject),
    url: upload.url,
    headers: upload.requiredHeaders ?? {},
    expiresInSeconds: upload.expiresInSeconds ?? 60,
  };
}

/** Tells the API the bytes are up; it checks the stored size and type and discards a mismatch (409). */
export async function apiCompleteUpload(objectId: string, tenantId?: string): Promise<StorageObjectView> {
  const school = schoolId(tenantId);
  const res = await apiClient().post("/v1/tenants/{tenantId}/storage/objects/{objectId}/complete", {
    path: { tenantId: school, objectId },
    tenantId: school,
    body: {},
  });
  return viewOf(res.object as unknown as RawObject);
}

export interface StorageDownloadLink {
  url: string;
  /** When the address stops working (the phone's clock, minus a margin for slow networks). Do not use it after this. */
  validUntil: number;
}

/** A margin so a link that is about to lapse is asked for again rather than handed to a slow download. */
const LINK_MARGIN_MS = 10_000;

/**
 * A short-lived address for one stored file, asked for NOW. Nothing is kept: each call is a fresh address (and an audit
 * entry on the server), so ask when the person taps, not when the screen loads. `validUntil` is for a caller that holds on
 * to the link for a moment: see downloadLinkIsFresh.
 */
export async function apiDownloadUrl(objectId: string, tenantId?: string, now: () => number = Date.now): Promise<StorageDownloadLink> {
  const school = schoolId(tenantId);
  const asked = now();
  const res = await apiClient().post("/v1/tenants/{tenantId}/storage/objects/{objectId}/download-url", {
    path: { tenantId: school, objectId },
    tenantId: school,
  }) as { status?: string; url?: string; expiresInSeconds?: number };
  if (res.status !== "ready" || !res.url) throw new StorageUploadError("not_configured", "Files can't be opened from this school yet. Ask the school's office.");
  return { url: res.url, validUntil: asked + (res.expiresInSeconds ?? 60) * 1000 - LINK_MARGIN_MS };
}

/** True while a link from apiDownloadUrl may still be used. */
export function downloadLinkIsFresh(link: StorageDownloadLink, now: () => number = Date.now): boolean {
  return now() < link.validUntil;
}

/** Removes a stored file. A family cannot delete a payment proof (403); that is the API's rule. */
export async function apiDeleteStorageObject(objectId: string, tenantId?: string): Promise<void> {
  const school = schoolId(tenantId);
  await apiClient().delete("/v1/tenants/{tenantId}/storage/objects/{objectId}", { path: { tenantId: school, objectId }, tenantId: school });
}

// ---------------------------------------------------------------- the whole upload

export type StorageUploadFailure = "too_big" | "type" | "not_configured" | "expired" | "refused" | "network" | "cancelled" | "not_readable";

/** An upload that did not happen, with the reason as words for a person (`message`) and as a kind for the screen. */
export class StorageUploadError extends Error {
  constructor(readonly kind: StorageUploadFailure, message: string) {
    super(message);
    this.name = "StorageUploadError";
  }
}

export interface ApiPutRequest {
  url: string;
  headers: Record<string, string>;
  /** The file to send. Whatever the app uses to name a local file (the phone: its file address). */
  source: string;
  /** The exact number of bytes in that file: what the signature was made for. */
  byteSize: number;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * Sends the exact bytes to a presigned address. The phone's is react-native-blob-util streaming the file from disk (a big
 * file never becomes a JS string or Blob). It answers the HTTP status whatever it is, and rejects only when there was no
 * answer at all (no signal) or the caller cancelled (reject with an Error whose name is "AbortError").
 */
export interface UploadTransport {
  put(request: ApiPutRequest): Promise<{ status: number }>;
}

export interface ApiUploadInput {
  tenantId?: string;
  ownerType: StorageOwnerType;
  ownerId?: string | null;
  fileName: string;
  contentType: string;
  /** The exact size of the file on disk, not the picker's idea of it. */
  byteSize: number;
  source: string;
}

export interface ApiUploadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** For tests. */
  now?: () => number;
}

/** An address is not used in its last seconds, whatever the clock says: the PUT needs time to reach the server. */
const ADDRESS_MARGIN_MS = 5_000;

/**
 * The whole upload: the size and type are checked first (no request if the file can't go), then the object is declared, the
 * bytes are PUT, and the upload is completed. If the presigned address has run out (the clock says so, or storage answers 403
 * to the PUT) the whole thing starts again ONCE with a fresh object; the second time it fails with a plain sentence. Any other
 * refusal, no signal, or a cancel, fails at once. Returns the completed object: its id is what a record keeps.
 */
export async function apiUploadFile(input: ApiUploadInput, transport: UploadTransport, options: ApiUploadOptions = {}): Promise<StorageObjectView> {
  const now = options.now ?? Date.now;
  const problem = check(input);
  if (problem) throw new StorageUploadError(problem.kind, problem.message);

  const cancelled = () => new StorageUploadError("cancelled", "The upload was cancelled.");
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (options.signal?.aborted) throw cancelled();
    const startedAt = now();
    const started = await apiStartUpload(input);
    const lapsed = () => now() - startedAt >= started.expiresInSeconds * 1000 - ADDRESS_MARGIN_MS;

    let status = 0;
    if (!lapsed()) {
      try {
        ({ status } = await transport.put({
          url: started.url, headers: started.headers, source: input.source, byteSize: input.byteSize,
          onProgress: options.onProgress, signal: options.signal,
        }));
      } catch (err) {
        if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw cancelled();
        throw new StorageUploadError("network", "The file did not go up. Check your connection and try again.");
      }
    }

    if (status >= 200 && status < 300) {
      try {
        return await apiCompleteUpload(started.object.id, input.tenantId);
      } catch (err) {
        if (isApiError(err) && err.status === 409) throw new StorageUploadError("refused", "The file did not arrive in one piece. Try sending it again.");
        throw err;
      }
    }

    // 0: the clock ran out before the PUT was tried. 403: storage says the address has expired (it also says so for a wrong
    // signature, which a second try with a fresh address would show again, and then the sentence below is the answer).
    if (status !== 0 && status !== 403) throw new StorageUploadError("refused", `The file was refused (${status}). Try again.`);
    // The abandoned object would be cleaned up by the server after a day; ask for it to go now, and never fail the upload over that.
    void apiDeleteStorageObject(started.object.id, input.tenantId).catch(() => {});
    if (attempt === 2) throw new StorageUploadError("expired", "The upload took too long to start and was stopped. Check your connection and try again.");
  }
  throw new StorageUploadError("expired", "The upload took too long to start and was stopped. Check your connection and try again.");
}

// ---------------------------------------------------------------- web browser Blob upload (F1) & attachment linking (F2-F5)

/** Uploads a browser Blob/File straight to presigned storage and completes it on the API. */
export async function apiUploadBlob(input: {
  tenantId?: string;
  ownerType: StorageOwnerType;
  ownerId?: string | null;
  fileName: string;
  contentType: string;
  blob: Blob;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}): Promise<StorageObjectView> {
  const byteSize = input.blob.size;
  const contentType = normalizedContentType(input.contentType || input.blob.type || "application/octet-stream");
  const problem = check({ ownerType: input.ownerType, contentType, byteSize });
  if (problem) throw new StorageUploadError(problem.kind, problem.message);

  const started = await apiStartUpload({
    tenantId: input.tenantId,
    ownerType: input.ownerType,
    ownerId: input.ownerId,
    fileName: input.fileName,
    contentType,
    byteSize,
  });

  input.onProgress?.(0.1);
  let res: Response;
  try {
    res = await fetch(started.url, {
      method: "PUT",
      headers: started.headers,
      body: input.blob.slice(0, byteSize, contentType),
      signal: input.signal,
    });
  } catch (err) {
    void apiDeleteStorageObject(started.object.id, input.tenantId).catch(() => {});
    if (input.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new StorageUploadError("cancelled", "The upload was cancelled.");
    }
    throw new StorageUploadError("network", "The file did not go up. Check your connection and try again.");
  }
  if (!res.ok) {
    void apiDeleteStorageObject(started.object.id, input.tenantId).catch(() => {});
    throw new StorageUploadError("refused", `The file was refused (${res.status}). Try again.`);
  }
  input.onProgress?.(0.95);
  const done = await apiCompleteUpload(started.object.id, input.tenantId);
  input.onProgress?.(1);
  return done;
}

export async function apiListAttachments(ownerType: string, ownerIds: string[], tenantId?: string) {
  const school = schoolId(tenantId);
  return apiClient().get("/v1/tenants/{tenantId}/attachments", {
    path: { tenantId: school },
    query: { ownerType, ownerIds: ownerIds.join(",") },
    tenantId: school,
  });
}

export async function apiCreateAttachment(
  body: {
    owner_type: "announcement" | "homework" | "homework_hand_in" | "learning_material" | "exam_paper" | "chat_message" | "payment_proof" | "document";
    owner_id: string;
    storage_object_id?: string | null;
    kind?: "document" | "video" | "image" | "audio" | "link";
    title: string;
    url?: string | null;
    original_filename?: string | null;
    content_type?: string | null;
    byte_size?: number | null;
  },
  tenantId?: string,
) {
  const school = schoolId(tenantId);
  return apiClient().post("/v1/tenants/{tenantId}/attachments", {
    path: { tenantId: school },
    tenantId: school,
    body,
  });
}

export async function apiDeleteAttachment(attachmentId: string, tenantId?: string) {
  const school = schoolId(tenantId);
  return apiClient().delete("/v1/tenants/{tenantId}/attachments/{attachmentId}", {
    path: { tenantId: school, attachmentId },
    tenantId: school,
  });
}

export async function apiSetSchoolLogo(objectId: string | null, tenantId?: string) {
  const school = schoolId(tenantId);
  return apiClient().patch("/v1/tenants/{tenantId}/school-profile/logo", {
    path: { tenantId: school },
    tenantId: school,
    body: { object_id: objectId },
  });
}

export async function apiSetStaffAvatar(staffId: string, objectId: string | null, tenantId?: string) {
  const school = schoolId(tenantId);
  return apiClient().patch("/v1/tenants/{tenantId}/staff/{staffId}/avatar", {
    path: { tenantId: school, staffId },
    tenantId: school,
    body: { object_id: objectId },
  });
}
