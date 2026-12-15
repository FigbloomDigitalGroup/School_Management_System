import {
  apiCreateAttachment, deleteFiles, examPaperFilePath, kindForMime, mimeForFile, onApi, paperImportPath,
  publicFileUrl, uploadFile, type MaterialKind, type UploadableFile,
} from "@figbloom/shared";
import { uploadPickedFileToApi } from "./apiUploads";
import { readPickedFile, type PickedFile } from "./pickFile";

/**
 * Mobile's own upload path — web's apps/web/src/lib/uploads.ts takes a
 * browser File, which doesn't exist on React Native. Same bucket/path
 * convention (public-assets, "<tenant>/avatars/staff-<id>.<ext>"), just
 * reading the local image-picker URI into a Blob instead and sending it the
 * way a phone has to (uploadFile).
 */

function extOf(uri: string): string {
  const m = /\.([a-zA-Z0-9]+)$/.exec(uri.split("?")[0] ?? "");
  return m ? m[1]!.toLowerCase() : "jpg";
}

export async function uploadAvatar(tenantId: string, teacherId: string, uri: string, mimeType?: string): Promise<string> {
  const name = `staff-${teacherId}.${extOf(uri)}`;
  const resolvedMime = mimeType ?? mimeForFile({ name }) ?? "image/jpeg";
  if (onApi()) {
    const obj = await uploadPickedFileToApi(
      { uri, name, mimeType: resolvedMime, sizeBytes: null },
      { tenantId, ownerType: "avatar", ownerId: teacherId },
    );
    return obj.id;
  }
  const path = `${tenantId}/avatars/${name}`;
  const file = await readPickedFile({ uri, name, mimeType: resolvedMime, sizeBytes: null });
  await uploadFile("public-assets", path, file, { upsert: true });
  return publicFileUrl(path);
}

/**
 * An exam paper's PDF or picture (or the reference sheet that goes with an online paper), from the phone. Staff write it;
 * families can read it once the paper opens. Same bucket and path as the website's upload.
 */
export async function uploadExamPaperFile(tenantId: string, paperId: string, picked: PickedFile): Promise<{ path: string; name: string }> {
  if (onApi()) {
    const obj = await uploadPickedFileToApi(picked, { tenantId, ownerType: "exam_paper", ownerId: paperId });
    await apiCreateAttachment(
      {
        owner_type: "exam_paper",
        owner_id: paperId,
        storage_object_id: obj.id,
        kind: kindForMime(obj.contentType),
        title: picked.name,
        original_filename: picked.name,
        content_type: obj.contentType,
        byte_size: obj.byteSize,
      },
      tenantId,
    );
    return { path: `storage:${obj.id}`, name: picked.name };
  }
  const path = examPaperFilePath(tenantId, paperId, picked.name);
  await uploadFile("private-documents", path, await readPickedFile(picked));
  return { path, name: picked.name };
}

/** Uploads a learning material file to apps/api storage and attaches it to the material record. */
export async function uploadLearningMaterialFile(
  tenantId: string,
  materialId: string,
  picked: PickedFile,
): Promise<{ objectId: string; kind: MaterialKind }> {
  const obj = await uploadPickedFileToApi(picked, { tenantId, ownerType: "learning_material", ownerId: materialId });
  const kind = kindForMime(obj.contentType);
  await apiCreateAttachment(
    {
      owner_type: "learning_material",
      owner_id: materialId,
      storage_object_id: obj.id,
      kind,
      title: picked.name,
      original_filename: picked.name,
      content_type: obj.contentType,
      byte_size: obj.byteSize,
    },
    tenantId,
  );
  return { objectId: obj.id, kind };
}

/**
 * The pages of a paper waiting for Bloom to read them: in the teacher's own folder of private-documents, where
 * the ai-assist function reads them and deletes them once read. If one fails to go up, the ones that did are taken
 * down again, so nothing is left waiting. Same folder and paths as the website's.
 */
export async function uploadPaperImportFiles(input: { tenantId: string; profileId: string; files: UploadableFile[] }): Promise<string[]> {
  const paths: string[] = [];
  try {
    for (const [i, file] of input.files.entries()) {
      const id = `${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 8)}`;
      const path = paperImportPath(input.tenantId, input.profileId, id, file.name);
      await uploadFile("private-documents", path, file);
      paths.push(path);
    }
    return paths;
  } catch (err) {
    await removePaperImportFiles(paths).catch(() => {});
    throw err;
  }
}

/** Takes uploaded pages down again, for a request that never reached Bloom (Bloom deletes the ones it read). */
export async function removePaperImportFiles(paths: string[]): Promise<void> {
  if (paths.length) await deleteFiles("private-documents", paths);
}
