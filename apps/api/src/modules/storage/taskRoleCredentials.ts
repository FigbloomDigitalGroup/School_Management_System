import { readFile } from "node:fs/promises";

/**
 * Temporary S3 credentials from the container's task role (ECS Fargate, EKS pod identity): no long-lived keys in the
 * environment. The ECS agent puts AWS_CONTAINER_CREDENTIALS_RELATIVE_URI into every container; a GET on
 * http://169.254.170.2<that path> answers { AccessKeyId, SecretAccessKey, Token, Expiration } and rotates them.
 *
 * Safety by construction, as src/log.ts: nothing from the endpoint (key, secret, token, response body) or the
 * authorization token is ever logged or put in an error. An error carries one fixed code naming what failed.
 */

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Epoch milliseconds after which the credentials stop working. Absent for static keys. */
  expiresAtMs?: number;
}

export type S3CredentialsProvider = () => Promise<S3Credentials>;

export type CredentialsFailureCode =
  | "credentials_endpoint_unreachable"
  | "credentials_endpoint_status"
  | "credentials_response_invalid"
  | "credentials_token_file_unreadable"
  | "credentials_expiring";

/** The message is the code, a constant: never a value from the endpoint, the environment or a file. */
export class CredentialsUnavailableError extends Error {
  constructor(readonly code: CredentialsFailureCode) {
    super(code);
    this.name = "CredentialsUnavailableError";
  }
}

const ECS_CREDENTIALS_ORIGIN = "http://169.254.170.2";
/** Where plain http is accepted for AWS_CONTAINER_CREDENTIALS_FULL_URI, as the AWS SDKs do: loopback and the pod-identity agent. */
const HTTP_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "169.254.170.2", "169.254.170.23", "[fd00:ec2::23]"]);

export interface ContainerCredentialsEndpoint {
  url: string;
  /** Value for the Authorization header (AWS_CONTAINER_AUTHORIZATION_TOKEN). */
  token?: string;
  /** File holding that value, read on every fetch because it rotates (AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE). Wins over `token`. */
  tokenFile?: string;
}

/**
 * The credentials endpoint named by the environment, or null when there is none (or it is not one we will call).
 * The relative form (ECS) wins over the full form, as in the AWS SDKs.
 */
export function containerCredentialsEndpointFromEnv(env: NodeJS.ProcessEnv): ContainerCredentialsEndpoint | null {
  const relative = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim();
  const full = env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim();
  let url: string | null = null;
  if (relative) {
    if (relative.startsWith("/") && !relative.startsWith("//")) url = `${ECS_CREDENTIALS_ORIGIN}${relative}`;
  } else if (full) {
    try {
      const u = new URL(full);
      if (u.protocol === "https:" || (u.protocol === "http:" && HTTP_HOSTS.has(u.hostname))) url = u.toString();
    } catch {
      url = null;
    }
  }
  if (!url) return null;
  return {
    url,
    token: env.AWS_CONTAINER_AUTHORIZATION_TOKEN?.trim() || undefined,
    tokenFile: env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE?.trim() || undefined,
  };
}

export interface ContainerCredentialsOptions {
  fetchImpl?: typeof fetch;
  /** Epoch milliseconds. Injected by tests. */
  now?: () => number;
  /** One request, body included. */
  timeoutMs?: number;
  /** Fetch new credentials when the cached ones have less than this left. */
  refreshBeforeExpiryMs?: number;
  /** After a failed fetch, do not ask again for this long (the cached credentials, if still valid, are used meanwhile). */
  retryAfterFailureMs?: number;
}

const MAX_RESPONSE_CHARS = 64 * 1024;

/**
 * Fetches, caches and refreshes the task role's credentials. One request at a time: callers that arrive while a
 * refresh is running wait for it instead of starting another.
 */
export class ContainerCredentialsSource {
  private cached: S3Credentials | null = null;
  private inflight: Promise<S3Credentials> | null = null;
  private failedAtMs: number | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly refreshBeforeExpiryMs: number;
  private readonly retryAfterFailureMs: number;

  constructor(
    private readonly endpoint: ContainerCredentialsEndpoint,
    options: ContainerCredentialsOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.refreshBeforeExpiryMs = options.refreshBeforeExpiryMs ?? 5 * 60_000;
    this.retryAfterFailureMs = options.retryAfterFailureMs ?? 5_000;
  }

  async get(): Promise<S3Credentials> {
    const held = this.cached;
    if (held && held.expiresAtMs! - this.now() > this.refreshBeforeExpiryMs) return held;
    const stillUsable = (c: S3Credentials | null): c is S3Credentials => c !== null && c.expiresAtMs! > this.now();
    if (this.failedAtMs !== null && this.now() - this.failedAtMs < this.retryAfterFailureMs && !this.inflight) {
      // The endpoint just failed: do not make every request wait for it again.
      if (stillUsable(held)) return held;
      throw new CredentialsUnavailableError("credentials_endpoint_unreachable");
    }
    try {
      return await this.refresh();
    } catch (err) {
      // Keep serving the credentials we have for as long as they are still valid.
      if (stillUsable(held)) return held;
      throw err;
    }
  }

  private refresh(): Promise<S3Credentials> {
    this.inflight ??= this.fetchCredentials()
      .then(
        (fresh) => {
          this.cached = fresh;
          this.failedAtMs = null;
          return fresh;
        },
        (err: unknown) => {
          this.failedAtMs = this.now();
          throw err;
        },
      )
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async authorization(): Promise<string | undefined> {
    if (this.endpoint.tokenFile) {
      try {
        return (await readFile(this.endpoint.tokenFile, "utf8")).trim() || undefined;
      } catch {
        throw new CredentialsUnavailableError("credentials_token_file_unreadable");
      }
    }
    return this.endpoint.token;
  }

  private async fetchCredentials(): Promise<S3Credentials> {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = await this.authorization();
    if (token) headers.authorization = token;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let status: number;
    let text: string;
    try {
      // `redirect: "error"`: the credentials endpoint never redirects, and the token must not follow one elsewhere.
      const res = await this.fetchImpl(this.endpoint.url, { method: "GET", headers, redirect: "error", signal: controller.signal });
      status = res.status;
      text = res.ok ? await res.text() : "";
    } catch {
      throw new CredentialsUnavailableError("credentials_endpoint_unreachable");
    } finally {
      clearTimeout(timer);
    }
    if (status < 200 || status > 299) throw new CredentialsUnavailableError("credentials_endpoint_status");
    return this.parse(text);
  }

  private parse(text: string): S3Credentials {
    const invalid = () => new CredentialsUnavailableError("credentials_response_invalid");
    if (text.length === 0 || text.length > MAX_RESPONSE_CHARS) throw invalid();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw invalid();
    }
    if (typeof body !== "object" || body === null) throw invalid();
    const { AccessKeyId, SecretAccessKey, Token, Expiration } = body as Record<string, unknown>;
    if (typeof AccessKeyId !== "string" || !AccessKeyId) throw invalid();
    if (typeof SecretAccessKey !== "string" || !SecretAccessKey) throw invalid();
    if (typeof Token !== "string" || !Token) throw invalid();
    const expiresAtMs = typeof Expiration === "string" ? Date.parse(Expiration) : Number.NaN;
    if (!Number.isFinite(expiresAtMs)) throw invalid();
    return { accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: Token, expiresAtMs };
  }
}

const shared = new Map<string, ContainerCredentialsSource>();

/**
 * The one cache for this endpoint in this process. `getStorageProvider()` builds a provider per call, so the cache
 * lives here, not in the provider: one fetch serves every request until the credentials are close to expiry.
 */
export function sharedContainerCredentials(endpoint: ContainerCredentialsEndpoint): S3CredentialsProvider {
  const key = [endpoint.url, endpoint.tokenFile ?? "", endpoint.token ? "token" : ""].join("\n");
  let source = shared.get(key);
  if (!source) {
    source = new ContainerCredentialsSource(endpoint);
    shared.set(key, source);
  }
  const found = source;
  return () => found.get();
}

/** Forget every cached credential (tests). */
export function resetSharedContainerCredentialsForTesting(): void {
  shared.clear();
}
