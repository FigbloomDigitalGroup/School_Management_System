import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLogSink } from "../src/log.js";
import {
  NotConfiguredStorageProvider,
  S3StorageProvider,
  storageProviderFromEnv,
  type StorageProvider,
} from "../src/modules/storage/storageProvider.js";
import {
  ContainerCredentialsSource,
  containerCredentialsEndpointFromEnv,
  resetSharedContainerCredentialsForTesting,
} from "../src/modules/storage/taskRoleCredentials.js";

/**
 * Task-role credentials for the S3 provider. No database and no network beyond a fake credentials endpoint on
 * 127.0.0.1 (the S3 calls themselves are a stubbed `fetch`), so this file does not need the disposable test database
 * the other storage tests use.
 */

const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const KEY = { tenantId: "t", objectKey: "tenants/t/general/abc" };
const BASE_ENV = { S3_BUCKET: "figbloom-test-bucket", S3_REGION: "eu-west-1" };

// ---- What the provider signed before task-role support existed (captured from the old code at a fixed time) -----------
const FIXED_NOW = "2026-12-03T10:20:30.000Z";
const HOST = "https://figbloom-test-bucket.s3.eu-west-1.amazonaws.com/tenants/t/general/abc";
const CRED = "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261203%2Feu-west-1%2Fs3%2Faws4_request";
const GOLDEN_UPLOAD = `${HOST}?X-Amz-Algorithm=AWS4-HMAC-SHA256&${CRED}&X-Amz-Date=20261203T102030Z&X-Amz-Expires=300&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost&X-Amz-Signature=358734a21354beeb172a0aa52c894ca79e1fbea1fc6123125e24b0310c8950f3`;
const GOLDEN_DOWNLOAD = `${HOST}?X-Amz-Algorithm=AWS4-HMAC-SHA256&${CRED}&X-Amz-Date=20261203T102030Z&X-Amz-Expires=600&X-Amz-SignedHeaders=host&response-content-disposition=attachment%3B%20filename%3D%22report.pdf%22&X-Amz-Signature=4ba0be5696a2a467906ea4e0e0d273e7af031ed95705d53e4628b9f5d999bce9`;
const GOLDEN_UPLOAD_TOKEN = `${HOST}?X-Amz-Algorithm=AWS4-HMAC-SHA256&${CRED}&X-Amz-Date=20261203T102030Z&X-Amz-Expires=300&X-Amz-Security-Token=TOKENEXAMPLE&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost&X-Amz-Signature=8f6cf69350083a7cfba5956b1196377b1092c731e640ca5e87c71b11655a822f`;
const auth = (signedHeaders: string, signature: string) =>
  `AWS4-HMAC-SHA256 Credential=${KEY_ID}/20261203/eu-west-1/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`;
const GOLDEN_AUTH = {
  PUT: auth("content-length;content-type;host;x-amz-content-sha256;x-amz-date", "0f023d736082c669aac90ea588c17b1edce5e5cede77dd7ed696643abb2cf439"),
  HEAD: auth("host;x-amz-content-sha256;x-amz-date", "e9576fde386f012990f493f55eb2261ad97bd8eb41f0eebc2d4821ce279fdccf"),
  GET: auth("host;x-amz-content-sha256;x-amz-date", "1387541011fb34216262158176d25906915298eac0c5d40d46637dd0033da51f"),
  DELETE: auth("host;x-amz-content-sha256;x-amz-date", "60ac359dac494119e664f7e6b6bf1919f41dd8cc5640e907bb585c731196f690"),
};
const GOLDEN_AUTH_TOKEN = {
  PUT: auth("content-length;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token", "1864ecdfe93aee5da883649b71e8249e11c0aa22c479b0b0eb354b1b43a666e3"),
  HEAD: auth("host;x-amz-content-sha256;x-amz-date;x-amz-security-token", "09c0ccf016dc9846d6af95b6c52955900946a21aecd66687cd845c9e0bc0daf2"),
  GET: auth("host;x-amz-content-sha256;x-amz-date;x-amz-security-token", "41c864b594132590b94425bf90e26ebd69d44bf7413ca2c75a2aa135a25aee85"),
  DELETE: auth("host;x-amz-content-sha256;x-amz-date;x-amz-security-token", "aaf3af4cbbd55f7438526137c464cec8a5b404920afd0f12946797c7216f8119"),
};

/** Every S3 call of the provider with `fetch` stubbed: what was signed, nothing sent anywhere. */
async function signedCalls(provider: StorageProvider): Promise<{ method: string; authorization: string; token?: string }[]> {
  const seen: { method: string; authorization: string; token?: string }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    seen.push({ method: init.method!, authorization: headers.authorization!, token: headers["x-amz-security-token"] });
    return new Response(null, { status: init.method === "DELETE" ? 204 : 200, headers: { etag: '"x"' } });
  });
  try {
    await provider.putObject({ ...KEY, contentType: "application/pdf", body: Buffer.from("hello") });
    await provider.headObject(KEY);
    await provider.getObject(KEY);
    await provider.deleteObject(KEY);
  } finally {
    vi.unstubAllGlobals();
  }
  return seen;
}

describe("S3 storage provider credentials: static keys, task role, and what happens when neither works", () => {
  // ---- a fake container credentials endpoint (the ECS agent) ------------------------------------------------------
  let endpoint: Server;
  let port: number;
  let hits: { path: string; authorization?: string }[];
  let issued: number;
  let plan: { status: number; body?: string; ttlMs: number; delayMs: number };
  let logLines: string[];
  let restoreLog: () => void;
  let tmp: string;
  let minute = 0;

  const fullUri = (path = "/creds") => `http://127.0.0.1:${port}${path}`;
  const roleEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...BASE_ENV, AWS_CONTAINER_CREDENTIALS_FULL_URI: fullUri(), ...extra });
  const keyId = (n: number) => `ASIATEMPKEY${n}`;
  const secret = (n: number) => `temp-secret-${n}-DoNotLeak`;
  const token = (n: number) => `temp-token-${n}-DoNotLeak`;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "figbloom-s3-creds-"));
    endpoint = createServer((req: IncomingMessage, res) => {
      hits.push({ path: req.url ?? "", authorization: req.headers.authorization });
      const respond = () => {
        if (plan.status !== 200) {
          res.statusCode = plan.status;
          res.end("LEAKED-BODY-TEXT secret-in-an-error-page");
          return;
        }
        issued += 1;
        res.setHeader("content-type", "application/json");
        res.end(
          plan.body ??
            JSON.stringify({
              AccessKeyId: keyId(issued),
              SecretAccessKey: secret(issued),
              Token: token(issued),
              Expiration: new Date(Date.now() + plan.ttlMs).toISOString(),
              RoleArn: "arn:aws:iam::111111111111:role/schools-api-task",
            }),
        );
      };
      if (plan.delayMs > 0) setTimeout(respond, plan.delayMs);
      else respond();
    });
    await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
    port = (endpoint.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    hits = [];
    issued = 0;
    plan = { status: 200, ttlMs: 6 * 3600_000, delayMs: 0 };
    logLines = [];
    restoreLog = setLogSink((line) => logLines.push(line));
    resetSharedContainerCredentialsForTesting();
  });

  afterEach(() => {
    restoreLog();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetSharedContainerCredentialsForTesting();
  });

  const freezeTime = (iso = FIXED_NOW) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
  };

  // ---- static keys: unchanged -------------------------------------------------------------------------------------
  it("static keys sign byte for byte what they signed before: presigned links and request headers", async () => {
    freezeTime();
    const plain = new S3StorageProvider({ bucket: "figbloom-test-bucket", region: "eu-west-1", accessKeyId: KEY_ID, secretAccessKey: SECRET });
    const up = await plain.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 1234 });
    const down = await plain.createPresignedDownload({ ...KEY, downloadFilename: "report.pdf", expiresInSeconds: 600 });
    expect(up).toEqual({ status: "ready", url: GOLDEN_UPLOAD, expiresInSeconds: 300, requiredHeaders: { "content-type": "application/pdf", "content-length": "1234" } });
    expect(down).toEqual({ status: "ready", url: GOLDEN_DOWNLOAD, expiresInSeconds: 600 });
    expect((await signedCalls(plain)).map((c) => [c.method, c.authorization, c.token])).toEqual(
      (["PUT", "HEAD", "GET", "DELETE"] as const).map((m) => [m, GOLDEN_AUTH[m], undefined]),
    );

    const withToken = new S3StorageProvider({ bucket: "figbloom-test-bucket", region: "eu-west-1", accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "TOKENEXAMPLE" });
    const upToken = await withToken.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 1234 });
    expect(upToken).toMatchObject({ status: "ready", url: GOLDEN_UPLOAD_TOKEN, expiresInSeconds: 300 });
    expect((await signedCalls(withToken)).map((c) => [c.method, c.authorization, c.token])).toEqual(
      (["PUT", "HEAD", "GET", "DELETE"] as const).map((m) => [m, GOLDEN_AUTH_TOKEN[m], "TOKENEXAMPLE"]),
    );
  });

  it("a download link asks for the file's own name in characters S3 accepts", async () => {
    const plain = new S3StorageProvider({ bucket: "figbloom-test-bucket", region: "eu-west-1", accessKeyId: KEY_ID, secretAccessKey: SECRET });
    const header = async (downloadFilename: string) => {
      const link = await plain.createPresignedDownload({ ...KEY, downloadFilename });
      return link.status === "ready" ? new URL(link.url).searchParams.get("response-content-disposition") : null;
    };
    expect(await header("Fee receipt (2).pdf")).toBe('attachment; filename="Fee receipt (2).pdf"');
    expect(await header('a"b\\c\r\nd.pdf')).toBe('attachment; filename="a_b_c__d.pdf"');
    // what a Mac calls a screenshot: the space before PM is not a plain one, and S3 answers 400 to it
    const mac = "Screenshot 2026-12-25 at 2.05.11\u202fPM.png";
    expect(await header(mac)).toBe(`attachment; filename="Screenshot 2026-12-25 at 2.05.11_PM.png"; filename*=UTF-8''Screenshot%202026-12-25%20at%202.05.11%E2%80%AFPM.png`);
    const accents = await header("Reçu d'école — nº 7 \"payé\" 🧾.jpg");
    expect(accents).toMatch(/^[\x20-\x7e]+$/);
    expect(decodeURIComponent(accents!.split("filename*=UTF-8''")[1]!)).toBe("Reçu d'école — nº 7 _payé_ 🧾.jpg");
    expect(accents!.split("filename*=UTF-8''")[1]).toMatch(/^[A-Za-z0-9%._~-]+$/);
  });

  it("the same keys given as a credentials provider (with a session token) sign exactly like static keys with that token", async () => {
    freezeTime();
    const viaRole = new S3StorageProvider({
      bucket: "figbloom-test-bucket",
      region: "eu-west-1",
      credentialsProvider: async () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "TOKENEXAMPLE", expiresAtMs: Date.now() + 6 * 3600_000 }),
    });
    const up = await viaRole.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 1234 });
    expect(up).toMatchObject({ status: "ready", url: GOLDEN_UPLOAD_TOKEN, expiresInSeconds: 300 }); // 6 hours left: not capped
    expect((await signedCalls(viaRole)).map((c) => [c.method, c.authorization, c.token])).toEqual(
      (["PUT", "HEAD", "GET", "DELETE"] as const).map((m) => [m, GOLDEN_AUTH_TOKEN[m], "TOKENEXAMPLE"]),
    );
  });

  it("static keys win: with keys set, the credentials endpoint is never called", async () => {
    const provider = storageProviderFromEnv(roleEnv({ S3_ACCESS_KEY_ID: KEY_ID, S3_SECRET_ACCESS_KEY: SECRET }));
    expect(provider.providerName).toBe("s3");
    const up = await provider.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 10 });
    expect(up.status).toBe("ready");
    if (up.status === "ready") {
      expect(up.url).toContain(`X-Amz-Credential=${KEY_ID}%2F`);
      expect(up.url).not.toContain("X-Amz-Security-Token");
    }
    await signedCalls(provider);
    expect(hits).toEqual([]);
  });

  // ---- nothing available: not configured -----------------------------------------------------------------------------
  it("without static keys or a usable credentials endpoint the provider is not configured", async () => {
    const cases: Array<[string, NodeJS.ProcessEnv]> = [
      ["no keys, no endpoint", { ...BASE_ENV }],
      ["no bucket", { S3_REGION: "eu-west-1", AWS_CONTAINER_CREDENTIALS_FULL_URI: fullUri() }],
      ["no region", { S3_BUCKET: "figbloom-test-bucket", AWS_CONTAINER_CREDENTIALS_FULL_URI: fullUri() }],
      ["only the key id of a static pair", roleEnv({ S3_ACCESS_KEY_ID: KEY_ID })],
      ["only the secret of a static pair", roleEnv({ S3_SECRET_ACCESS_KEY: SECRET })],
      ["a relative uri that is not a path", { ...BASE_ENV, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "v2/credentials/x" }],
      ["a relative uri that names another host", { ...BASE_ENV, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "//evil.example/creds" }],
      ["plain http to a host that is not loopback or the agent", { ...BASE_ENV, AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://evil.example/creds" }],
      ["a full uri that is not a url", { ...BASE_ENV, AWS_CONTAINER_CREDENTIALS_FULL_URI: "not a url" }],
    ];
    for (const [label, env] of cases) {
      const provider = storageProviderFromEnv(env);
      expect(provider, label).toBeInstanceOf(NotConfiguredStorageProvider);
      expect(await provider.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 1 }), label).toEqual({
        status: "not_configured",
        reason: "storage_provider_not_configured",
      });
    }
    expect(hits).toEqual([]);
  });

  it("an S3StorageProvider needs keys or a credentials provider, and says which fields without echoing any value", () => {
    expect(() => new S3StorageProvider({ bucket: "b", region: "eu-west-1" })).toThrow("S3StorageProvider needs accessKeyId and secretAccessKey, or credentialsProvider");
    expect(() => new S3StorageProvider({ bucket: "b", region: "eu-west-1", accessKeyId: KEY_ID })).toThrow(/needs accessKeyId and secretAccessKey/);
  });

  // ---- finding the endpoint ----------------------------------------------------------------------------------------
  it("reads the endpoint from the environment: the ECS relative path goes to the agent's fixed address", () => {
    expect(containerCredentialsEndpointFromEnv({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc-123" })).toEqual({
      url: "http://169.254.170.2/v2/credentials/abc-123",
      token: undefined,
      tokenFile: undefined,
    });
    // relative wins over full (as in the AWS SDKs); the authorization value and file are carried along
    expect(
      containerCredentialsEndpointFromEnv({
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "https://elsewhere.example/creds",
        AWS_CONTAINER_AUTHORIZATION_TOKEN: "Bearer abc",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/var/run/token",
      }),
    ).toEqual({ url: "http://169.254.170.2/v2/credentials/abc", token: "Bearer abc", tokenFile: "/var/run/token" });
    expect(containerCredentialsEndpointFromEnv({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "https://creds.example/path" })?.url).toBe("https://creds.example/path");
    expect(containerCredentialsEndpointFromEnv({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" })?.url).toBe("http://169.254.170.23/v1/credentials");
    expect(containerCredentialsEndpointFromEnv({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://[fd00:ec2::23]/v1/credentials" })).not.toBeNull();
    expect(containerCredentialsEndpointFromEnv({})).toBeNull();
  });

  // ---- task role credentials: used, cached, refreshed ------------------------------------------------------------------
  it("relative-URI credentials are fetched from the agent, cached, and refreshed five minutes before they expire", async () => {
    const real = Date.now();
    let offsetMs = 0;
    const asked: string[] = [];
    const endpointFromEcs = containerCredentialsEndpointFromEnv({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-1" })!;
    const source = new ContainerCredentialsSource(endpointFromEcs, {
      now: () => real + offsetMs,
      // The agent's address is not reachable here: send what the code asked of it to the fake endpoint instead.
      fetchImpl: (input, init) => {
        asked.push(String(input));
        return fetch(String(input).replace("http://169.254.170.2", `http://127.0.0.1:${port}`), init);
      },
    });
    plan.ttlMs = 10 * 60_000;

    const first = await source.get();
    expect(asked).toEqual(["http://169.254.170.2/v2/credentials/task-1"]);
    expect(hits).toEqual([{ path: "/v2/credentials/task-1", authorization: undefined }]);
    expect(first).toMatchObject({ accessKeyId: keyId(1), secretAccessKey: secret(1), sessionToken: token(1) });
    expect(first.expiresAtMs! - real).toBeGreaterThan(9 * 60_000);

    offsetMs = 4 * 60_000; // six minutes left: still more than the five-minute margin
    expect(await source.get()).toBe(first);
    expect(hits).toHaveLength(1);

    offsetMs = 6 * 60_000; // four minutes left: refreshed before it expires
    plan.ttlMs = offsetMs + 10 * 60_000; // (the fake clock is six minutes ahead of the server's: new credentials get ten minutes on it)
    const second = await source.get();
    expect(hits).toHaveLength(2);
    expect(second).toMatchObject({ accessKeyId: keyId(2), sessionToken: token(2) });
    expect(await source.get()).toBe(second);
    expect(hits).toHaveLength(2);
  });

  it("a provider from the environment signs with the role's temporary credentials and the session token", async () => {
    plan.ttlMs = 6 * 3600_000;
    const provider = storageProviderFromEnv(roleEnv());
    expect(provider.providerName).toBe("s3");
    const up = await provider.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 10 });
    expect(up.status).toBe("ready");
    if (up.status === "ready") {
      expect(up.url).toContain(`X-Amz-Credential=${keyId(1)}%2F`);
      expect(up.url).toContain(`X-Amz-Security-Token=${token(1)}`);
      expect(up.expiresInSeconds).toBe(300);
      expect(up.url).not.toContain(secret(1));
    }
    const calls = await signedCalls(provider);
    expect(calls.map((c) => c.token)).toEqual([token(1), token(1), token(1), token(1)]);
    for (const c of calls) expect(c.authorization).toContain(`Credential=${keyId(1)}/`);
    // `getStorageProvider()` makes a provider per call: the credentials are fetched once for all of them.
    await storageProviderFromEnv(roleEnv()).createPresignedDownload(KEY);
    await storageProviderFromEnv(roleEnv()).createPresignedDownload(KEY);
    expect(hits).toHaveLength(1);
  });

  it("only one refresh runs at a time, however many requests arrive together", async () => {
    plan.delayMs = 60;
    const source = new ContainerCredentialsSource({ url: fullUri() });
    const results = await Promise.all(Array.from({ length: 8 }, () => source.get()));
    expect(hits).toHaveLength(1);
    expect(new Set(results.map((r) => r.accessKeyId))).toEqual(new Set([keyId(1)]));
  });

  it("sends the authorization value on every fetch, re-reading the token file (it rotates)", async () => {
    const file = join(tmp, "token");
    writeFileSync(file, "token-one\n");
    // A margin larger than the lifetime: every get() fetches again.
    const source = new ContainerCredentialsSource({ url: fullUri(), tokenFile: file, token: "ignored-when-a-file-is-set" }, { refreshBeforeExpiryMs: 100 * 3600_000 });
    await source.get();
    writeFileSync(file, "token-two\n");
    await source.get();
    expect(hits.map((h) => h.authorization)).toEqual(["token-one", "token-two"]);

    hits = [];
    const withValue = new ContainerCredentialsSource({ url: fullUri(), token: "Bearer from-the-env" });
    await withValue.get();
    expect(hits.map((h) => h.authorization)).toEqual(["Bearer from-the-env"]);
  });

  // ---- the link must not outlive the credentials ---------------------------------------------------------------------
  it("caps the signed link's lifetime at what the credentials have left", async () => {
    plan.ttlMs = 150_000; // two and a half minutes left
    const provider = storageProviderFromEnv(roleEnv({ S3_PRESIGN_TTL_SECONDS: "900" }));
    const up = await provider.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 10, expiresInSeconds: 900 });
    const down = await provider.createPresignedDownload({ ...KEY });
    for (const link of [up, down]) {
      expect(link.status).toBe("ready");
      if (link.status !== "ready") continue;
      expect(link.expiresInSeconds).toBeLessThanOrEqual(150);
      expect(link.expiresInSeconds).toBeGreaterThan(140);
      expect(new URL(link.url).searchParams.get("X-Amz-Expires")).toBe(String(link.expiresInSeconds));
    }
    // With the same request and long-lived credentials nothing is capped.
    resetSharedContainerCredentialsForTesting();
    plan.ttlMs = 6 * 3600_000;
    const long = await storageProviderFromEnv(roleEnv()).createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 10, expiresInSeconds: 900 });
    expect(long).toMatchObject({ status: "ready", expiresInSeconds: 900 });
  });

  it("refuses credentials with under a minute left instead of signing something that dies at once", async () => {
    plan.ttlMs = 30_000;
    const provider = storageProviderFromEnv(roleEnv());
    const expected = { status: "error", code: "s3_credentials_unavailable" };
    expect(await provider.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 10 })).toEqual(expected);
    expect(await provider.createPresignedDownload(KEY)).toEqual(expected);
    expect(await provider.putObject({ ...KEY, contentType: "application/pdf", body: Buffer.from("x") })).toEqual(expected);
    expect(await provider.getObject(KEY)).toEqual(expected);
    expect(await provider.headObject(KEY)).toEqual(expected);
    expect(await provider.deleteObject(KEY)).toEqual(expected);
  });

  // ---- the endpoint fails: a clean failure, nothing leaked -----------------------------------------------------------------
  it("an endpoint failure is a clean 'storage unavailable' result and leaks nothing: not a body, a key, a token or an address", async () => {
    const AUTH = "TOP-SECRET-AUTHORIZATION-TOKEN";
    const closed = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const variants: Array<[string, () => NodeJS.ProcessEnv]> = [
      ["the endpoint answers 500 with a body", () => { plan = { ...plan, status: 500 }; return roleEnv({ AWS_CONTAINER_AUTHORIZATION_TOKEN: AUTH }); }],
      ["the endpoint answers 403", () => { plan = { ...plan, status: 403 }; return roleEnv({ AWS_CONTAINER_AUTHORIZATION_TOKEN: AUTH }); }],
      ["the answer is not JSON", () => { plan = { ...plan, body: "<html>LEAKED-BODY-TEXT</html>" }; return roleEnv({ AWS_CONTAINER_AUTHORIZATION_TOKEN: AUTH }); }],
      ["the answer lacks the session token", () => { plan = { ...plan, body: JSON.stringify({ AccessKeyId: "LEAKED-KEY-ID", SecretAccessKey: "LEAKED-SECRET", Expiration: new Date(Date.now() + 3600_000).toISOString() }) }; return roleEnv(); }],
      ["the expiry is not a date", () => { plan = { ...plan, body: JSON.stringify({ AccessKeyId: "LEAKED-KEY-ID", SecretAccessKey: "LEAKED-SECRET", Token: "LEAKED-TOKEN", Expiration: "tomorrow-ish" }) }; return roleEnv(); }],
      ["nothing listens at the address", () => roleEnv({ AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${closed}/creds`, AWS_CONTAINER_AUTHORIZATION_TOKEN: AUTH })],
      ["the token file is missing", () => roleEnv({ AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: join(tmp, "no-such-file") })],
    ];
    const LEAKS = ["LEAKED-BODY-TEXT", "LEAKED-KEY-ID", "LEAKED-SECRET", "LEAKED-TOKEN", AUTH, "no-such-file", "127.0.0.1", "/creds"];
    for (const [label, makeEnv] of variants) {
      plan = { status: 200, ttlMs: 6 * 3600_000, delayMs: 0 };
      resetSharedContainerCredentialsForTesting();
      freezeTime(new Date(Date.UTC(2031, 0, 1, 0, (minute += 5))).toISOString()); // five minutes on: a fresh log line each time
      logLines.length = 0;
      const provider = storageProviderFromEnv(makeEnv());
      const results = [
        await provider.createPresignedUpload({ ...KEY, contentType: "application/pdf", maxBytes: 10 }),
        await provider.createPresignedDownload(KEY),
        await provider.putObject({ ...KEY, contentType: "application/pdf", body: Buffer.from("x") }),
        await provider.getObject(KEY),
        await provider.headObject(KEY),
        await provider.deleteObject(KEY),
      ];
      for (const r of results) expect(r, label).toEqual({ status: "error", code: "s3_credentials_unavailable" });
      const everything = JSON.stringify(results) + logLines.join("\n");
      for (const leak of LEAKS) expect(everything, `${label}: ${leak}`).not.toContain(leak);
      // one warning line, by code only, however many operations failed
      expect(logLines, label).toHaveLength(1);
      expect(JSON.parse(logLines[0]!)).toMatchObject({ level: "warn", msg: "storage_credentials_unavailable" });
      expect(JSON.parse(logLines[0]!).error_code, label).toMatch(/^credentials_/);
      vi.useRealTimers();
    }
  });

  it("the failure codes name what failed and are the whole error message", async () => {
    plan = { status: 500, ttlMs: 1, delayMs: 0 };
    await expect(new ContainerCredentialsSource({ url: fullUri() }).get()).rejects.toMatchObject({
      name: "CredentialsUnavailableError",
      code: "credentials_endpoint_status",
      message: "credentials_endpoint_status",
    });
    plan = { status: 200, ttlMs: 1, delayMs: 0, body: "{}" };
    await expect(new ContainerCredentialsSource({ url: fullUri() }).get()).rejects.toMatchObject({ code: "credentials_response_invalid", message: "credentials_response_invalid" });
    await expect(new ContainerCredentialsSource({ url: fullUri(), tokenFile: join(tmp, "missing") }).get()).rejects.toMatchObject({
      code: "credentials_token_file_unreadable",
      message: "credentials_token_file_unreadable",
    });
    plan = { status: 200, ttlMs: 1, delayMs: 200 };
    await expect(new ContainerCredentialsSource({ url: fullUri() }, { timeoutMs: 20 }).get()).rejects.toMatchObject({ code: "credentials_endpoint_unreachable" });
  });

  it("while the endpoint is failing, credentials that are still valid keep being used, and it is not asked again at once", async () => {
    const real = Date.now();
    let offsetMs = 0;
    const source = new ContainerCredentialsSource({ url: fullUri() }, { now: () => real + offsetMs });
    plan.ttlMs = 6 * 60_000; // six minutes: valid, and inside the margin once a minute has passed
    const first = await source.get();
    expect(hits).toHaveLength(1);

    plan = { ...plan, status: 500 };
    offsetMs = 90_000; // refresh due, endpoint failing: the held credentials (4.5 minutes left) are used
    expect(await source.get()).toBe(first);
    expect(hits).toHaveLength(2);
    expect(await source.get()).toBe(first); // inside the retry pause: no new request
    expect(hits).toHaveLength(2);

    offsetMs = 7 * 60_000; // they have expired and the endpoint still fails: an error, then no new request during the pause
    await expect(source.get()).rejects.toMatchObject({ code: "credentials_endpoint_status" });
    expect(hits).toHaveLength(3);
    await expect(source.get()).rejects.toMatchObject({ code: "credentials_endpoint_unreachable" });
    expect(hits).toHaveLength(3);

    plan = { ...plan, status: 200, ttlMs: 6 * 3600_000 }; // the endpoint recovers and the pause is over
    offsetMs = 7 * 60_000 + 6_000;
    const recovered = await source.get();
    expect(recovered.accessKeyId).toBe(keyId(2));
    expect(hits).toHaveLength(4);
  });
});
