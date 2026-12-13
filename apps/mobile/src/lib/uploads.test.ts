import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { uploadPickedFileToApi } from "./apiUploads";
import { readPickedFile } from "./pickFile";
import { uploadAvatar } from "./uploads";

jest.mock("./apiUploads", () => ({
  uploadPickedFileToApi: jest.fn(),
}));
jest.mock("./pickFile", () => ({
  readPickedFile: jest.fn(async () => ({ name: "staff-u1.jpg", mimeType: "image/jpeg", blob: {} })),
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  uploadFile: jest.fn(async () => {}),
  publicFileUrl: jest.fn((p: string) => `https://cdn.test/${p}`),
}));

const mockedUploadApi = uploadPickedFileToApi as unknown as jest.Mock;
const mockedUploadSupa = shared.uploadFile as unknown as jest.Mock;

beforeEach(() => {
  initBackend({ kind: "supabase" });
  mockedUploadApi.mockReset();
  mockedUploadSupa.mockClear();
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
