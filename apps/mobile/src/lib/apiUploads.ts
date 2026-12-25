import { Linking } from "react-native";
import ReactNativeBlobUtil from "react-native-blob-util";
import {
  apiDownloadUrl, apiUploadFile, isApiError, StorageUploadError,
  type ApiPutRequest, type StorageObjectView, type StorageOwnerType, type UploadTransport,
} from "@figbloom/shared";
import { pickFile, PDF_OR_IMAGE, type FileSource, type PickedFile } from "./pickFile";

/**
 * Files from the phone to apps/api (FIG-1907, phone M3): declare the file, PUT the exact bytes to the presigned address,
 * complete it. The steps, the size and type checks and the start-again-once when the address has run out are the shared
 * package's (packages/shared/src/api/storageApi.ts, apiUploadFile); this is the phone's part:
 *
 *  - the PUT, by react-native-blob-util straight from the file on disk (a photo or a PDF never becomes a JS Blob or a base64
 *    string, whatever its size);
 *  - the file's real size from the disk, which is what the signed address is made for;
 *  - a photo is shrunk by the picker itself (maxWidth/maxHeight and quality) before it is sent, so a camera photo of several MB
 *    is a few hundred KB: nothing here decodes or re-encodes an image.
 *
 * Nothing on the API takes an object id on a record yet, so no screen calls these on the API build today (capabilities.ts keeps
 * the file buttons hidden there); they are what the pages will call once a record can link a file.
 */

/** The file's address as blob-util wants it: a plain path (it accepts "file://" too, but a path is what it documents). */
function localPath(source: string): string {
  return source.replace(/^file:\/\//, "");
}

/** The PUT of the shared upload, over react-native-blob-util. It answers the HTTP status as it is and rejects only with no answer or on a cancel. */
export const blobUtilTransport: UploadTransport = {
  async put({ url, headers, source, onProgress, signal }: ApiPutRequest) {
    const task = ReactNativeBlobUtil.fetch("PUT", url, headers, ReactNativeBlobUtil.wrap(localPath(source)));
    if (onProgress) task.uploadProgress({ interval: 250 }, (sent, total) => { if (total > 0) onProgress(Math.min(1, sent / total)); });
    const stop = () => { task.cancel(() => {}); };
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    try {
      const res = await task;
      return { status: res.info().status };
    } catch (err) {
      // blob-util rejects a cancelled request like any failed one; the caller's own signal says which it was.
      if (signal?.aborted) throw Object.assign(new Error("The upload was cancelled."), { name: "AbortError" });
      throw err;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  },
};

/** How long a side of a photo may be, per kind of upload, so a camera photo (4000 px, several MB) goes up small. */
export const UPLOAD_PIXELS: Readonly<Record<StorageOwnerType, number>> = {
  avatar: 1024, school_logo: 1024, payment_proof: 2000,
  directory_document: 2000, export_artifact: 2000, medication_authorization: 2000, general: 2000,
  homework_attachment: 2000, homework_hand_in: 2000, learning_material: 2000, exam_paper: 2000,
  announcement_attachment: 2000, chat_attachment: 2000, expense_receipt: 2000,
};

/**
 * Gets one file from the camera, the gallery or the files, shrunk if it is a photo. null when the person backs out (nothing
 * is sent, no request is made).
 */
export function pickForUpload(source: FileSource, ownerType: StorageOwnerType, documentTypes: string[] = PDF_OR_IMAGE): Promise<PickedFile | null> {
  return pickFile(source, documentTypes, { maxPixels: UPLOAD_PIXELS[ownerType] });
}

/** The file's exact size on the disk: the signed address is made for exactly that many bytes. The picker's own idea of it is the fallback. */
async function sizeOnDisk(picked: PickedFile): Promise<number> {
  try {
    const size = Number((await ReactNativeBlobUtil.fs.stat(localPath(picked.uri))).size);
    if (size > 0) return size;
  } catch {
    // some file providers' addresses can't be measured; the picker's number is then the best there is
  }
  if (picked.sizeBytes !== null && picked.sizeBytes > 0) return picked.sizeBytes;
  throw new StorageUploadError("not_readable", "Could not read that file. Choose it again.");
}

export interface UploadPickedOptions {
  ownerType: StorageOwnerType;
  /** What the owner type needs: the invoice of a payment proof, the person of an avatar. */
  ownerId?: string | null;
  tenantId?: string;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * Sends a picked file to the API and answers the completed object (its id is what a record keeps). A file over its limit is
 * refused before any request, with the size and the limit in words. Rejects with a StorageUploadError (`kind` says why, `message`
 * says it to the person) or, when the API itself refuses (not allowed, signed out), with the shared ApiError.
 */
export async function uploadPickedFileToApi(picked: PickedFile, options: UploadPickedOptions): Promise<StorageObjectView> {
  const byteSize = await sizeOnDisk(picked);
  return apiUploadFile(
    {
      tenantId: options.tenantId, ownerType: options.ownerType, ownerId: options.ownerId,
      fileName: picked.name, contentType: picked.mimeType, byteSize, source: picked.uri,
    },
    blobUtilTransport,
    { onProgress: options.onProgress, signal: options.signal },
  );
}

/** Picks a file and sends it. null when the person backed out of the picker. */
export async function pickAndUploadToApi(source: FileSource, options: UploadPickedOptions & { documentTypes?: string[] }): Promise<StorageObjectView | null> {
  const picked = await pickForUpload(source, options.ownerType, options.documentTypes);
  if (!picked) return null;
  return uploadPickedFileToApi(picked, options);
}

/** Opens a stored file in the phone's own app for it. The address is asked for now, at the tap, and used at once: it is short-lived and never kept. */
export async function openStoredFile(objectId: string, tenantId?: string): Promise<void> {
  await Linking.openURL((await apiDownloadUrl(objectId, tenantId)).url);
}

/** A failed upload or open, in words for the person holding the phone. */
export function uploadErrorMessage(err: unknown): string {
  if (err instanceof StorageUploadError) return err.message;
  if (isApiError(err)) {
    if (err.status === 401) return "You've been signed out. Sign in again and retry.";
    if (err.status === 403) return "You aren't allowed to send a file for this.";
    if (err.code === "network_error" || err.code === "timeout") return "Can't reach the server. Check your connection and try again.";
  }
  return "Could not send the file. Try again.";
}
