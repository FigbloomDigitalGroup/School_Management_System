import { LEARNING_MEDIA_BUCKET, addAttachment, attachmentFilePath, draftTitle, kindForLink, kindForMime, mimeForFile, removeMediaFiles, storeFile, type AttachmentOwner, type MediaDraft } from "@figbloom/shared";

/**
 * Uploads to the learning-media bucket (supabase/migrations/20261026020000_learning_materials.sql).
 *
 * Anything over 6 MB goes through Supabase's resumable (TUS) endpoint in 6 MB
 * chunks: a lesson video can be hundreds of MB on school Wi-Fi, and a dropped
 * connection picks up where it left off instead of starting again. Smaller
 * files take the ordinary single request.
 *
 * The hosted project's global upload limit (Dashboard -> Storage -> Settings)
 * caps both, whatever the bucket allows.
 */

export class UploadCancelled extends Error {
  constructor() {
    super("Upload cancelled.");
  }
}

export interface UploadHandle {
  /** Resolves when the file is stored; rejects with UploadCancelled after cancel(). */
  done: Promise<void>;
  cancel: () => void;
}

/**
 * Starts uploading one file to `path` in learning-media. `onProgress` gets
 * 0 to 1. Nothing is overwritten: paths carry a timestamp.
 */
export function uploadLearningMedia(path: string, file: File, contentType: string, onProgress: (fraction: number) => void): UploadHandle {
  // S3, through the files API: big files go in parts (each retried), with progress, and cancelling stops the upload
  // and throws away the parts already sent.
  const abort = new AbortController();
  const done = storeFile(LEARNING_MEDIA_BUCKET, path, file, contentType, { onProgress, signal: abort.signal })
    .catch((err: unknown) => { throw abort.signal.aborted ? new UploadCancelled() : err; });
  return { done, cancel: () => abort.abort() };


}

/** A file or link picked in the form, with the browser File it came from. */
export type WebMediaDraft = (Extract<MediaDraft, { type: "file" }> & { file: File }) | Extract<MediaDraft, { type: "link" }>;

export interface BatchProgress {
  /** 1-based index of the item being saved. */
  index: number;
  total: number;
  name: string;
  /** 0 to 1, for the current file. */
  fraction: number;
}

export interface AttachmentBatch {
  done: Promise<void>;
  cancel: () => void;
}

/**
 * Saves a form's new attachments to an announcement or homework one after
 * another: links straight in, files uploaded first. Stops at the first
 * failure or a cancel; everything already saved stays, and the caller says
 * what didn't make it.
 */
export function saveAttachments(
  tenantId: string,
  owner: AttachmentOwner,
  ownerId: string,
  drafts: WebMediaDraft[],
  onProgress: (p: BatchProgress) => void,
  /** Called as each one is saved, so a retry after a failure doesn't add it twice. */
  onItemSaved: (draft: WebMediaDraft) => void = () => {},
): AttachmentBatch {
  let current: UploadHandle | null = null;
  let cancelled = false;
  const done = (async () => {
    for (const [i, d] of drafts.entries()) {
      if (cancelled) throw new UploadCancelled();
      const title = draftTitle(d);
      const report = (fraction: number) => onProgress({ index: i + 1, total: drafts.length, name: title, fraction });
      report(0);
      if (d.type === "link") {
        await addAttachment(owner, ownerId, { kind: kindForLink(d.url), title, url: d.url });
        report(1);
        onItemSaved(d);
        continue;
      }
      const mime = mimeForFile(d.file);
      if (!mime) throw new Error(`"${d.file.name}" isn't a type of file we can share.`);
      const path = attachmentFilePath(tenantId, owner, ownerId, d.file.name);
      current = uploadLearningMedia(path, d.file, mime, report);
      await current.done;
      current = null;
      try {
        await addAttachment(owner, ownerId, { kind: kindForMime(mime), title, filePath: path, fileName: d.file.name, mimeType: mime, sizeBytes: d.file.size });
      } catch (err) {
        await removeMediaFiles([path]).catch(() => {});
        throw err;
      }
      onItemSaved(d);
    }
  })();
  return {
    done,
    cancel: () => {
      cancelled = true;
      current?.cancel();
    },
  };
}

/** "Uploading 2 of 3: Cells video (45%)". */
export function batchProgressLabel(p: BatchProgress | null): string {
  if (!p) return "";
  const pct = Math.round(p.fraction * 100);
  return `${p.total > 1 ? `Saving ${p.index} of ${p.total}: ` : "Saving "}${p.name} (${pct}%)`;
}
