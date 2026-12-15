import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { uploadPickedFileToApi } from "./apiUploads";
import { readPickedFile } from "./pickFile";
import { uploadAvatar, uploadExamPaperFile, uploadLearningMaterialFile } from "./uploads";

jest.mock("./apiUploads", () => ({
  uploadPickedFileToApi: jest.fn(),
}));
jest.mock("./pickFile", () => ({
  readPickedFile: jest.fn(async () => ({ name: "staff-u1.jpg", mimeType: "image/jpeg", blob: {} })),
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiCreateAttachment: jest.fn(async () => ({ attachment: { id: "att-1" } })),
  uploadFile: jest.fn(async () => {}),
  publicFileUrl: jest.fn((p: string) => `https://cdn.test/${p}`),
}));

const mockedUploadApi = uploadPickedFileToApi as unknown as jest.Mock;
const mockedUploadSupa = shared.uploadFile as unknown as jest.Mock;
const mockedCreateAttachment = shared.apiCreateAttachment as unknown as jest.Mock;

beforeEach(() => {
  initBackend({ kind: "supabase" });
  mockedUploadApi.mockReset();
  mockedUploadSupa.mockClear();
  mockedCreateAttachment.mockClear();
  (readPickedFile as unknown as jest.Mock).mockClear();
});
afterEach(() => initBackend({ kind: "supabase" }));

describe("uploadAvatar", () => {
  it("uploads via uploadPickedFileToApi and returns objectId on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    mockedUploadApi.mockResolvedValue({
      id: "obj-123", ownerType: "avatar", ownerId: "u1", fileName: "staff-u1.jpg",
      contentType: "image/jpeg", byteSize: 512, status: "available",
    });

    const out = await uploadAvatar("t1", "u1", "file:///tmp/photo.jpg", "image/jpeg");
    expect(out).toBe("obj-123");
    expect(mockedUploadApi).toHaveBeenCalledWith(
      { uri: "file:///tmp/photo.jpg", name: "staff-u1.jpg", mimeType: "image/jpeg", sizeBytes: null },
      { tenantId: "t1", ownerType: "avatar", ownerId: "u1" },
    );
    expect(mockedUploadSupa).not.toHaveBeenCalled();
  });

  it("uploads to public-assets bucket on Supabase", async () => {
    const out = await uploadAvatar("t1", "u1", "file:///tmp/photo.png", "image/png");
    expect(out).toBe("https://cdn.test/t1/avatars/staff-u1.png");
    expect(mockedUploadSupa).toHaveBeenCalledWith("public-assets", "t1/avatars/staff-u1.png", expect.anything(), { upsert: true });
    expect(mockedUploadApi).not.toHaveBeenCalled();
  });
});

describe("API attachment uploads (FIG-1873)", () => {
  const pickedPdf = { uri: "file:///tmp/notes.pdf", name: "notes.pdf", mimeType: "application/pdf", sizeBytes: 2048 };

  it("uploads exam paper file via storage object presign + attachment link on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    mockedUploadApi.mockResolvedValue({
      id: "obj-exam-1", ownerType: "exam_paper", ownerId: "paper-1", fileName: "notes.pdf",
      contentType: "application/pdf", byteSize: 2048, status: "available",
    });

    const out = await uploadExamPaperFile("t1", "paper-1", pickedPdf);
    expect(out).toEqual({ path: "storage:obj-exam-1", name: "notes.pdf" });
    expect(mockedUploadApi).toHaveBeenCalledWith(pickedPdf, { tenantId: "t1", ownerType: "exam_paper", ownerId: "paper-1" });
    expect(mockedCreateAttachment).toHaveBeenCalledWith(
      {
        owner_type: "exam_paper",
        owner_id: "paper-1",
        storage_object_id: "obj-exam-1",
        kind: "document",
        title: "notes.pdf",
        original_filename: "notes.pdf",
        content_type: "application/pdf",
        byte_size: 2048,
      },
      "t1",
    );
    expect(mockedUploadSupa).not.toHaveBeenCalled();
  });

  it("uploads learning material file via storage object presign + attachment link on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    mockedUploadApi.mockResolvedValue({
      id: "obj-mat-1", ownerType: "learning_material", ownerId: "mat-1", fileName: "notes.pdf",
      contentType: "application/pdf", byteSize: 2048, status: "available",
    });

    const out = await uploadLearningMaterialFile("t1", "mat-1", pickedPdf);
    expect(out).toEqual({ objectId: "obj-mat-1", kind: "document" });
    expect(mockedUploadApi).toHaveBeenCalledWith(pickedPdf, { tenantId: "t1", ownerType: "learning_material", ownerId: "mat-1" });
    expect(mockedCreateAttachment).toHaveBeenCalledWith(
      {
        owner_type: "learning_material",
        owner_id: "mat-1",
        storage_object_id: "obj-mat-1",
        kind: "document",
        title: "notes.pdf",
        original_filename: "notes.pdf",
        content_type: "application/pdf",
        byte_size: 2048,
      },
      "t1",
    );
  });
});
