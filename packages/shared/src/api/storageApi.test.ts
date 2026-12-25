import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import {
  apiDownloadUrl, apiUploadFile, downloadLinkIsFresh, StorageUploadError, storageUploadProblem, STORAGE_LIMITS,
  type ApiPutRequest, type ApiUploadInput, type UploadTransport,
} from "./storageApi";
import { createMemoryTokenStore } from "./tokenStore";

/**
 * Files on the API (FIG-1907, phone M3): declare, PUT the exact bytes, complete; start again once when the address ran out;
 * a fresh download address each time. The PUT itself is the app's (the phone's is react-native-blob-util), so here it is a fake.
 */

const T = "11111111-1111-4111-8111-111111111111";
const INVOICE = "44444444-4444-4444-8444-444444444444";
const OBJ1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJ2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const S3 = "https://bucket.s3.test/tenants/x/payment_proof/";
const START = `POST /v1/tenants/${T}/storage/objects`;
const complete = (id: string) => `POST /v1/tenants/${T}/storage/objects/${id}/complete`;
const del = (id: string) => `DELETE /v1/tenants/${T}/storage/objects/${id}`;

const rawObject = (id: string, status = "pending_upload") => ({
  id, owner_resource_type: "payment_proof", owner_resource_id: INVOICE, original_filename: "slip.jpg", content_type: "image/jpeg", byte_size: 2_000_000, status,
});
const ready = (id: string, expiresInSeconds = 300): FakeReply => ({
  status: 201,
  body: { object: rawObject(id), upload: { status: "ready", url: `${S3}${id}?sig=1`, expiresInSeconds, requiredHeaders: { "content-type": "image/jpeg", "content-length": "2000000" } } },
});

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u" }));
  setApiActiveTenant(T);
  return api;
}
afterEach(() => { vi.unstubAllGlobals(); resetApiClient(); resetBackend(); });

const input: ApiUploadInput = { ownerType: "payment_proof", ownerId: INVOICE, fileName: "slip.jpg", contentType: "image/jpeg", byteSize: 2_000_000, source: "/cache/slip.jpg" };

/** A transport that answers each PUT with the next status (a number) or fails (an Error), and records what it was asked. */
function transportOf(...answers: (number | Error)[]): UploadTransport & { puts: ApiPutRequest[] } {
  const puts: ApiPutRequest[] = [];
  return {
    puts,
    put: async (request) => {
      puts.push(request);
      const next = answers[Math.min(puts.length - 1, answers.length - 1)]!;
      if (next instanceof Error) throw next;
      return { status: next };
    },
  };
}

describe("storageUploadProblem: checked before any request", () => {
  it("says in plain words that a file is over the limit of its kind of upload", () => {
    expect(storageUploadProblem({ ownerType: "payment_proof", contentType: "image/jpeg", byteSize: 12 * 1024 ** 2 })).toBe(
      "That file is 12 MB and the most that can be sent here is 10 MB. Choose a smaller one (a photo taken from further away is smaller).",
    );
    expect(storageUploadProblem({ ownerType: "avatar", contentType: "image/png", byteSize: 6 * 1024 ** 2 })).toContain("5 MB");
    expect(storageUploadProblem({ ownerType: "exam_paper", contentType: "application/pdf", byteSize: 26 * 1024 ** 2 })).toBe(
      "That file is 26 MB and the most that can be sent here is 25 MB. Choose a smaller one.",
    );
  });

  it("refuses a kind of file the type does not take, and an empty file", () => {
    expect(storageUploadProblem({ ownerType: "payment_proof", contentType: "application/zip", byteSize: 1000 })).toBe("That kind of file can't be sent here. Choose a photo or a PDF.");
    expect(storageUploadProblem({ ownerType: "avatar", contentType: "application/pdf", byteSize: 1000 })).toContain("Choose a photo");
    expect(storageUploadProblem({ ownerType: "payment_proof", contentType: "image/jpeg", byteSize: 0 })).toBe("That file is empty.");
  });

  it("accepts a file within the limits, whatever the case or parameters of its type", () => {
    expect(storageUploadProblem({ ownerType: "payment_proof", contentType: "IMAGE/JPEG; charset=x", byteSize: 10 * 1024 ** 2 })).toBeNull();
    expect(storageUploadProblem({ ownerType: "learning_material", contentType: "application/pdf", byteSize: 25 * 1024 ** 2 })).toBeNull();
  });

  it("keeps the limits the API documents (STORAGE-OWNER-TYPES.md)", () => {
    expect(STORAGE_LIMITS.payment_proof.maxBytes).toBe(10 * 1024 ** 2);
    expect(STORAGE_LIMITS.avatar.maxBytes).toBe(5 * 1024 ** 2);
    expect(STORAGE_LIMITS.school_logo.maxBytes).toBe(5 * 1024 ** 2);
    expect(STORAGE_LIMITS.general.maxBytes).toBe(25 * 1024 ** 2);
    expect(STORAGE_LIMITS.expense_receipt.maxBytes).toBe(10 * 1024 ** 2);
  });
});

describe("apiUploadFile", () => {
  it("declares the exact file, PUTs it with every header the API named, then completes it", async () => {
    boot({ [START]: ready(OBJ1), [complete(OBJ1)]: { body: { object: rawObject(OBJ1, "available") } } });
    const transport = transportOf(200);
    const progress = vi.fn();
    const done = await apiUploadFile(input, transport, { onProgress: progress });

    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([START, complete(OBJ1)]);
    const start = api.callsTo(START)[0]!;
    expect(start.body).toEqual({ owner_resource_type: "payment_proof", owner_resource_id: INVOICE, original_filename: "slip.jpg", content_type: "image/jpeg", byte_size: 2_000_000 });
    expect(start.headers["x-tenant-id"]).toBe(T);
    expect(transport.puts).toHaveLength(1);
    expect(transport.puts[0]).toMatchObject({
      url: `${S3}${OBJ1}?sig=1`, source: "/cache/slip.jpg", byteSize: 2_000_000, headers: { "content-type": "image/jpeg", "content-length": "2000000" },
    });
    expect(transport.puts[0]!.onProgress).toBe(progress);
    expect(done).toMatchObject({ id: OBJ1, status: "available", ownerType: "payment_proof", ownerId: INVOICE, fileName: "slip.jpg" });
  });

  it("an oversize file is refused before ANY network call", async () => {
    boot({});
    const transport = transportOf(200);
    await expect(apiUploadFile({ ...input, byteSize: 11 * 1024 ** 2 }, transport)).rejects.toMatchObject({ kind: "too_big", message: expect.stringContaining("10 MB") });
    expect(api.calls).toHaveLength(0);
    expect(transport.puts).toHaveLength(0);
  });

  it("a file of the wrong kind is refused before any network call", async () => {
    boot({});
    await expect(apiUploadFile({ ...input, contentType: "video/mp4" }, transportOf(200))).rejects.toMatchObject({ kind: "type" });
    expect(api.calls).toHaveLength(0);
  });

  it("when the address has expired (the PUT answers 403) starts the whole upload again once, with a new object, and completes that one", async () => {
    let n = 0;
    boot({
      [START]: () => ready(n++ === 0 ? OBJ1 : OBJ2),
      [del(OBJ1)]: { status: 204 },
      [complete(OBJ2)]: { body: { object: rawObject(OBJ2, "available") } },
    });
    const transport = transportOf(403, 200);
    const done = await apiUploadFile(input, transport);
    expect(done.id).toBe(OBJ2);
    expect(api.callsTo(START)).toHaveLength(2);
    expect(transport.puts.map((p) => p.url)).toEqual([`${S3}${OBJ1}?sig=1`, `${S3}${OBJ2}?sig=1`]);
    expect(api.callsTo(complete(OBJ1))).toHaveLength(0);
    expect(api.callsTo(del(OBJ1))).toHaveLength(1);
  });

  it("when the clock says the address has run out before the PUT, starts again once without sending to the dead address", async () => {
    let n = 0;
    boot({ [START]: () => ready(n++ === 0 ? OBJ1 : OBJ2, 60), [del(OBJ1)]: { status: 204 }, [complete(OBJ2)]: { body: { object: rawObject(OBJ2, "available") } } });
    // The first address lives 60 s; the phone's clock jumps 61 s after it was issued (a long pause), the second is fresh.
    const t = 1_000_000;
    const ticks = [0, 61_000, 61_000, 61_000, 61_000];
    const now = vi.fn(() => t + (ticks.shift() ?? 61_000));
    const transport = transportOf(200);
    const done = await apiUploadFile(input, transport, { now });
    expect(done.id).toBe(OBJ2);
    expect(transport.puts.map((p) => p.url)).toEqual([`${S3}${OBJ2}?sig=1`]);
  });

  it("expired twice: stops with a clear message, after exactly two starts and two PUTs", async () => {
    let n = 0;
    boot({ [START]: () => ready(n++ === 0 ? OBJ1 : OBJ2), [del(OBJ1)]: { status: 204 }, [del(OBJ2)]: { status: 204 } });
    const transport = transportOf(403, 403);
    await expect(apiUploadFile(input, transport)).rejects.toMatchObject({
      kind: "expired", message: "The upload took too long to start and was stopped. Check your connection and try again.",
    });
    expect(api.callsTo(START)).toHaveLength(2);
    expect(transport.puts).toHaveLength(2);
    expect(api.calls.filter((c) => c.path.endsWith("/complete"))).toHaveLength(0);
  });

  it("a failed clean-up of the abandoned object never fails the upload", async () => {
    let n = 0;
    boot({
      [START]: () => ready(n++ === 0 ? OBJ1 : OBJ2),
      [del(OBJ1)]: { status: 403, body: { error: { code: "forbidden", message: "no" } } },
      [complete(OBJ2)]: { body: { object: rawObject(OBJ2, "available") } },
    });
    await expect(apiUploadFile(input, transportOf(403, 200))).resolves.toMatchObject({ id: OBJ2 });
  });

  it("a network failure on the PUT stops at once (no second start), in words, and nothing is completed", async () => {
    boot({ [START]: ready(OBJ1) });
    const transport = transportOf(new Error("Network request failed"));
    const err = await apiUploadFile(input, transport).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageUploadError);
    expect(err).toMatchObject({ kind: "network", message: "The file did not go up. Check your connection and try again." });
    expect(api.callsTo(START)).toHaveLength(1);
    expect(api.calls.filter((c) => c.path.endsWith("/complete"))).toHaveLength(0);
  });

  it("another refusal from storage (not an expired address) is not retried", async () => {
    boot({ [START]: ready(OBJ1) });
    const transport = transportOf(500);
    await expect(apiUploadFile(input, transport)).rejects.toMatchObject({ kind: "refused", message: "The file was refused (500). Try again." });
    expect(api.callsTo(START)).toHaveLength(1);
    expect(transport.puts).toHaveLength(1);
  });

  it("a cancel stops the PUT's wait and completes nothing", async () => {
    boot({ [START]: ready(OBJ1) });
    const controller = new AbortController();
    const abort = Object.assign(new Error("cancelled"), { name: "AbortError" });
    const transport: UploadTransport = { put: async () => { controller.abort(); throw abort; } };
    await expect(apiUploadFile(input, transport, { signal: controller.signal })).rejects.toMatchObject({ kind: "cancelled" });
    expect(api.calls.filter((c) => c.path.endsWith("/complete"))).toHaveLength(0);
  });

  it("already cancelled before it starts: no request at all", async () => {
    boot({});
    const controller = new AbortController();
    controller.abort();
    await expect(apiUploadFile(input, transportOf(200), { signal: controller.signal })).rejects.toMatchObject({ kind: "cancelled" });
    expect(api.calls).toHaveLength(0);
  });

  it("says so when the server has no file storage set up (not_configured), and sends nothing", async () => {
    boot({ [START]: { status: 201, body: { object: rawObject(OBJ1), upload: { status: "not_configured", reason: "storage_provider_not_configured" } } } });
    const transport = transportOf(200);
    await expect(apiUploadFile(input, transport)).rejects.toMatchObject({ kind: "not_configured" });
    expect(transport.puts).toHaveLength(0);
  });

  it("a refusal on completing (the stored file does not match what was declared) is words, not a code", async () => {
    boot({ [START]: ready(OBJ1), [complete(OBJ1)]: { status: 409, body: { error: { code: "conflict", message: "The uploaded object does not match" } } } });
    await expect(apiUploadFile(input, transportOf(200))).rejects.toMatchObject({ kind: "refused", message: "The file did not arrive in one piece. Try sending it again." });
  });

  it("a refusal on declaring (not allowed to upload for this invoice) reaches the screen as the API's own error", async () => {
    boot({ [START]: { status: 403, body: { error: { code: "forbidden", message: "Not allowed" } } } });
    await expect(apiUploadFile(input, transportOf(200))).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("apiDownloadUrl", () => {
  const route = `POST /v1/tenants/${T}/storage/objects/${OBJ1}/download-url`;

  it("asks for a fresh address every time and keeps none", async () => {
    let n = 0;
    boot({ [route]: () => ({ body: { status: "ready", url: `https://bucket.s3.test/get?n=${++n}`, expiresInSeconds: 300 } }) });
    const a = await apiDownloadUrl(OBJ1);
    const b = await apiDownloadUrl(OBJ1);
    expect(a.url).not.toBe(b.url);
    expect(api.callsTo(route)).toHaveLength(2);
  });

  it("says when the address stops being usable, with a margin, and downloadLinkIsFresh follows it", async () => {
    boot({ [route]: { body: { status: "ready", url: "https://bucket.s3.test/get", expiresInSeconds: 300 } } });
    const link = await apiDownloadUrl(OBJ1, undefined, () => 1_000_000);
    expect(link.validUntil).toBe(1_000_000 + 300_000 - 10_000);
    expect(downloadLinkIsFresh(link, () => 1_000_000 + 289_999)).toBe(true);
    expect(downloadLinkIsFresh(link, () => 1_000_000 + 290_000)).toBe(false);
  });

  it("a school with no storage set up (503 not_configured) is an error, not a link", async () => {
    boot({ [route]: { status: 503, body: { status: "not_configured", reason: "storage_provider_not_configured" } } });
    await expect(apiDownloadUrl(OBJ1)).rejects.toMatchObject({ status: 503 });
  });
});
