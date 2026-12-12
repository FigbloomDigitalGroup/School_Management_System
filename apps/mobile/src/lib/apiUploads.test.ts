import { Linking } from "react-native";
import ReactNativeBlobUtil from "react-native-blob-util";
import * as shared from "@figbloom/shared";
import { openStoredFile, pickAndUploadToApi, pickForUpload, uploadErrorMessage, uploadPickedFileToApi } from "./apiUploads";
import { pickFile, type PickedFile } from "./pickFile";

// FIG-1907 (phone M3): files go to the API's presigned addresses with react-native-blob-util, streamed from the file on disk.
// The API is a fake `fetch`, blob-util is a mock; nothing is sent anywhere and no emulator is involved.

jest.mock("react-native-blob-util", () => ({
  __esModule: true,
  default: { fetch: jest.fn(), wrap: jest.fn((p: string) => `wrapped:${p}`), fs: { stat: jest.fn(), readFile: jest.fn() } },
}));
jest.mock("./pickFile", () => ({ pickFile: jest.fn(), PDF_OR_IMAGE: ["pdf", "images"] }));

const blob = ReactNativeBlobUtil as unknown as {
  fetch: jest.Mock; wrap: jest.Mock; fs: { stat: jest.Mock; readFile: jest.Mock };
};
const pick = pickFile as unknown as jest.Mock;

const T = "11111111-1111-4111-8111-111111111111";
const INVOICE = "44444444-4444-4444-8444-444444444444";
const OBJ1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJ2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MB = 1024 * 1024;

const slip: PickedFile = { uri: "file:///data/cache/slip.jpg", name: "slip.jpg", mimeType: "image/jpeg", sizeBytes: 2_000_000 };

const rawObject = (id: string, status: string) => ({
  id, owner_resource_type: "payment_proof", owner_resource_id: INVOICE, original_filename: "slip.jpg", content_type: "image/jpeg", byte_size: 2_000_000, status,
});

/** The calls the fake API was sent, as "METHOD /path". */
let sent: string[];
let bodies: Record<string, unknown>;
let starts: number;

/** A stand-in for apps/api: every start answers a new object with an address that lasts 5 minutes. */
function fakeApi(overrides: Record<string, () => { status: number; body: unknown }> = {}) {
  sent = []; bodies = {}; starts = 0;
  jest.spyOn(globalThis, "fetch").mockImplementation((async (input: string, init?: { method?: string; body?: string }) => {
    const path = new URL(input).pathname;
    const route = `${init?.method} ${path}`;
    sent.push(route);
    bodies[route] = init?.body ? JSON.parse(init.body) : undefined;
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const own = Object.entries(overrides).find(([k]) => route === `${k.replace("{T}", T)}`);
    if (own) { const r = own[1](); return answer(r.status, r.body); }
    if (route === `POST /v1/tenants/${T}/storage/objects`) {
      const id = starts++ === 0 ? OBJ1 : OBJ2;
      return answer(201, { object: rawObject(id, "pending_upload"), upload: { status: "ready", url: `https://bucket.s3.test/${id}?sig=1`, expiresInSeconds: 300, requiredHeaders: { "content-type": "image/jpeg" } } });
    }
    const done = /\/storage\/objects\/([^/]+)\/complete$/.exec(path);
    if (done) return answer(200, { object: rawObject(done[1]!, "available") });
    if (route.startsWith("DELETE ")) return new Response(null, { status: 204 });
    const link = /\/storage\/objects\/([^/]+)\/download-url$/.exec(path);
    if (link) return answer(200, { status: "ready", url: `https://bucket.s3.test/get/${link[1]}?n=${sent.length}`, expiresInSeconds: 300 });
    return answer(404, { error: { code: "not_found", message: "no route" } });
  }) as unknown as typeof fetch);
}

/** What blob-util answers to each PUT, in order: a status, or a failure. */
function putAnswers(...answers: (number | Error)[]) {
  let i = 0;
  blob.fetch.mockImplementation(() => {
    const answer = answers[Math.min(i++, answers.length - 1)]!;
    const task = Object.assign(
      answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ info: () => ({ status: answer }) }),
      { uploadProgress: jest.fn(), cancel: jest.fn() },
    );
    if (answer instanceof Error) task.catch(() => {});
    return task;
  });
}

beforeEach(() => {
  shared.initBackend({ kind: "api", apiUrl: "https://api.test" });
  shared.resetApiClient();
  shared.setApiTokenStore(shared.createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u" }));
  shared.setApiActiveTenant(T);
  blob.fetch.mockReset();
  blob.wrap.mockClear();
  blob.fs.stat.mockReset().mockResolvedValue({ size: 2_000_000 });
  blob.fs.readFile.mockReset();
  pick.mockReset();
  fakeApi();
});
afterEach(() => {
  jest.restoreAllMocks();
  shared.resetApiClient();
  shared.initBackend({ kind: "supabase" });
});

const options = { ownerType: "payment_proof" as const, ownerId: INVOICE };

describe("uploadPickedFileToApi", () => {
  it("declares the file at its size on disk, streams the file to the presigned address with the named headers, then completes", async () => {
    putAnswers(200);
    const done = await uploadPickedFileToApi({ ...slip, sizeBytes: null }, options);

    expect(sent).toEqual([`POST /v1/tenants/${T}/storage/objects`, `POST /v1/tenants/${T}/storage/objects/${OBJ1}/complete`]);
    expect(bodies[`POST /v1/tenants/${T}/storage/objects`]).toEqual({
      owner_resource_type: "payment_proof", owner_resource_id: INVOICE, original_filename: "slip.jpg", content_type: "image/jpeg", byte_size: 2_000_000,
    });
    expect(blob.fs.stat).toHaveBeenCalledWith("/data/cache/slip.jpg");
    // the file goes by its path (blob-util streams it); no Blob or base64 of it is made in JS
    expect(blob.wrap).toHaveBeenCalledWith("/data/cache/slip.jpg");
    expect(blob.fetch).toHaveBeenCalledWith("PUT", `https://bucket.s3.test/${OBJ1}?sig=1`, { "content-type": "image/jpeg" }, "wrapped:/data/cache/slip.jpg");
    expect(blob.fs.readFile).not.toHaveBeenCalled();
    expect(done).toMatchObject({ id: OBJ1, status: "available" });
  });

  it("reports progress as a fraction of what was sent", async () => {
    putAnswers(200);
    const progress = jest.fn();
    blob.fetch.mockImplementationOnce(() => {
      const task = Object.assign(Promise.resolve({ info: () => ({ status: 200 }) }), {
        uploadProgress: jest.fn((_cfg: unknown, cb: (sent: number, total: number) => void) => { cb(500_000, 2_000_000); cb(2_000_000, 2_000_000); }),
        cancel: jest.fn(),
      });
      return task;
    });
    await uploadPickedFileToApi(slip, { ...options, onProgress: progress });
    expect(progress.mock.calls).toEqual([[0.25], [1]]);
  });

  it("an oversize file is refused in words before any request or any read of the file", async () => {
    putAnswers(200);
    const big = { ...slip, sizeBytes: 12 * MB };
    blob.fs.stat.mockResolvedValue({ size: 12 * MB });
    await expect(uploadPickedFileToApi(big, options)).rejects.toMatchObject({
      kind: "too_big", message: expect.stringMatching(/12 MB and the most that can be sent here is 10 MB/),
    });
    expect(sent).toEqual([]);
    expect(blob.fetch).not.toHaveBeenCalled();
  });

  it("a file the picker could not measure is measured on the disk, and refused if it is over", async () => {
    putAnswers(200);
    blob.fs.stat.mockResolvedValue({ size: 30 * MB });
    await expect(uploadPickedFileToApi({ ...slip, sizeBytes: null, name: "p.pdf", mimeType: "application/pdf" }, { ownerType: "payment_proof", ownerId: INVOICE })).rejects.toMatchObject({ kind: "too_big" });
    expect(sent).toEqual([]);
  });

  it("when the address has expired (storage answers 403) it starts again once, with a new object, and completes that one", async () => {
    putAnswers(403, 200);
    const done = await uploadPickedFileToApi(slip, options);
    expect(done.id).toBe(OBJ2);
    expect(blob.fetch.mock.calls.map((c) => c[1])).toEqual([`https://bucket.s3.test/${OBJ1}?sig=1`, `https://bucket.s3.test/${OBJ2}?sig=1`]);
    expect(sent.filter((r) => r.endsWith("/storage/objects"))).toHaveLength(2);
    expect(sent).toContain(`POST /v1/tenants/${T}/storage/objects/${OBJ2}/complete`);
    expect(sent).not.toContain(`POST /v1/tenants/${T}/storage/objects/${OBJ1}/complete`);
  });

  it("expired again on the second try: fails with a clear message, after two PUTs and no completion", async () => {
    putAnswers(403, 403);
    await expect(uploadPickedFileToApi(slip, options)).rejects.toMatchObject({
      kind: "expired", message: "The upload took too long to start and was stopped. Check your connection and try again.",
    });
    expect(blob.fetch).toHaveBeenCalledTimes(2);
    expect(sent.filter((r) => r.endsWith("/complete"))).toEqual([]);
  });

  it("no signal during the PUT: fails at once in words, with no second try and nothing completed", async () => {
    putAnswers(new Error("Network request failed"));
    await expect(uploadPickedFileToApi(slip, options)).rejects.toMatchObject({ kind: "network", message: "The file did not go up. Check your connection and try again." });
    expect(blob.fetch).toHaveBeenCalledTimes(1);
    expect(sent.filter((r) => r.endsWith("/complete"))).toEqual([]);
  });

  it("a cancel asks blob-util to stop the PUT and ends the upload as cancelled", async () => {
    const controller = new AbortController();
    let cancel: jest.Mock | undefined;
    blob.fetch.mockImplementation(() => {
      let fail: (e: Error) => void = () => {};
      const pending = new Promise((_resolve, reject) => { fail = reject; });
      cancel = jest.fn(() => fail(new Error("canceled")));
      const task = Object.assign(pending, { uploadProgress: jest.fn(), cancel });
      setTimeout(() => controller.abort(), 0);
      return task;
    });
    await expect(uploadPickedFileToApi(slip, { ...options, signal: controller.signal })).rejects.toMatchObject({ kind: "cancelled" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(sent.filter((r) => r.endsWith("/complete"))).toEqual([]);
  });

  it("a file that can be neither measured nor was measured by the picker is not sent", async () => {
    blob.fs.stat.mockRejectedValue(new Error("ENOENT"));
    await expect(uploadPickedFileToApi({ ...slip, sizeBytes: null }, options)).rejects.toMatchObject({ kind: "not_readable", message: "Could not read that file. Choose it again." });
    expect(sent).toEqual([]);
    expect(blob.fetch).not.toHaveBeenCalled();
  });

  it("falls back to the picker's size when the address cannot be measured", async () => {
    putAnswers(200);
    blob.fs.stat.mockRejectedValue(new Error("not a file path"));
    await uploadPickedFileToApi({ ...slip, uri: "content://provider/doc/7", sizeBytes: 1_234_567 }, options);
    expect(bodies[`POST /v1/tenants/${T}/storage/objects`]).toMatchObject({ byte_size: 1_234_567 });
    expect(blob.wrap).toHaveBeenCalledWith("content://provider/doc/7");
  });
});

describe("pickAndUploadToApi", () => {
  it("a cancelled pick sends nothing and answers null", async () => {
    pick.mockResolvedValue(null);
    await expect(pickAndUploadToApi("gallery", options)).resolves.toBeNull();
    expect(sent).toEqual([]);
    expect(blob.fetch).not.toHaveBeenCalled();
    expect(blob.fs.stat).not.toHaveBeenCalled();
  });

  it("asks the picker to shrink the photo (the picker's own maxWidth/maxHeight), by the kind of upload, then uploads what it gave", async () => {
    pick.mockResolvedValue(slip);
    putAnswers(200);
    const done = await pickAndUploadToApi("camera", options);
    expect(pick).toHaveBeenCalledWith("camera", ["pdf", "images"], { maxPixels: 2000 });
    expect(done?.id).toBe(OBJ1);

    pick.mockResolvedValue(null);
    await pickForUpload("gallery", "avatar");
    expect(pick).toHaveBeenLastCalledWith("gallery", ["pdf", "images"], { maxPixels: 1024 });
  });
});

describe("openStoredFile", () => {
  it("asks for a new address at every tap and opens it at once", async () => {
    const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
    await openStoredFile(OBJ1);
    await openStoredFile(OBJ1);
    const links = sent.filter((r) => r.endsWith("/download-url"));
    expect(links).toHaveLength(2);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]![0]).not.toBe(open.mock.calls[1]![0]);
    expect(open.mock.calls[0]![0]).toMatch(new RegExp(`^https://bucket.s3.test/get/${OBJ1}`));
  });
});

describe("uploadErrorMessage", () => {
  it("says the upload's own sentence, and puts the API's refusals in words", () => {
    expect(uploadErrorMessage(new shared.StorageUploadError("too_big", "That file is 12 MB."))).toBe("That file is 12 MB.");
    expect(uploadErrorMessage(new shared.ApiError({ status: 403, code: "forbidden", message: "x" }))).toBe("You aren't allowed to send a file for this.");
    expect(uploadErrorMessage(new shared.ApiError({ status: 401, code: "unauthorized", message: "x" }))).toBe("You've been signed out. Sign in again and retry.");
    expect(uploadErrorMessage(new shared.ApiError({ status: 0, code: "network_error", message: "x" }))).toBe("Can't reach the server. Check your connection and try again.");
    expect(uploadErrorMessage(new Error("boom"))).toBe("Could not send the file. Try again.");
  });
});
