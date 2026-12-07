import { createHash, createHmac } from "node:crypto";
import { logError, logInfo } from "../../log.js";
import {
  containerCredentialsEndpointFromEnv,
  CredentialsUnavailableError,
  sharedContainerCredentials,
  type S3Credentials,
  type S3CredentialsProvider,
} from "../storage/taskRoleCredentials.js";
import { accountEmail } from "./accountEmail.js";
import type { AccountNotifier, DeliveryResult } from "./notifier.js";

/**
 * Account e-mail (invitations and password resets) through AWS SES v2 (no Resend dependency).
 * Uses ECS task-role temporary credentials via taskRoleCredentials.ts by default (or explicit static
 * credentials for local testing), and signs `POST /v2/email/outbound-emails` with AWS SigV4.
 *
 * Contract with routes (src/http/routes/accounts.ts): returns "sent" on 2xx and "not_configured" on any
 * error so one-time tokens are still surfaced once to the issuer instead of being lost. Never logs tokens
 * or email addresses.
 */
export interface SesNotifierOptions {
  region: string;
  /** e.g. `FigBloom <no-reply@figbloom.org>`; must be a verified figbloom.org identity in SES outside local/test. */
  from: string;
  /** The web app's origin; links are `${linkBaseUrl}/accept-invite?token=...` and `/reset-password?token=...`. */
  linkBaseUrl: string;
  configurationSetName?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  credentialsProvider?: S3CredentialsProvider;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const FROM_PATTERN = /^[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+$|^[^<>]*<[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+>$/;
const REGION_PATTERN = /^[a-z]{2}-[a-z-]+-\d+$/;

function extractEmailAddress(from: string): string {
  const angled = /<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>/.exec(from);
  return (angled?.[1] ?? from).trim().toLowerCase();
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function amzTimestamps(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function deriveSesSigningKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "ses");
  return hmacSha256(kService, "aws4_request");
}

export function createSesNotifier(opts: SesNotifierOptions): AccountNotifier {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const nowFn = opts.now ?? (() => new Date());
  const baseUrl = (opts.endpoint ?? `https://email.${opts.region}.amazonaws.com`).replace(/\/$/, "");
  const path = "/v2/email/outbound-emails";

  const resolveCreds = async (): Promise<S3Credentials | null> => {
    if (opts.accessKeyId && opts.secretAccessKey) {
      return {
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        sessionToken: opts.sessionToken,
      };
    }
    if (!opts.credentialsProvider) return null;
    return opts.credentialsProvider();
  };

  return {
    configured: true,
    async send(message): Promise<DeliveryResult> {
      const email = message.email.trim();
      if (!email) return "not_configured";
      const content = accountEmail(message, opts.linkBaseUrl);
      if (!content) return "not_configured";

      let creds: S3Credentials | null;
      try {
        creds = await resolveCreds();
      } catch (err) {
        logError("account_email_failed", {
          outcome: message.kind,
          error_class: err instanceof CredentialsUnavailableError ? err.code : err instanceof Error ? err.name : typeof err,
        });
        return "not_configured";
      }
      if (!creds) {
        logError("account_email_failed", { outcome: message.kind, error_class: "ses_credentials_unavailable" });
        return "not_configured";
      }

      const payload: Record<string, unknown> = {
        FromEmailAddress: opts.from,
        Destination: { ToAddresses: [email] },
        Content: {
          Simple: {
            Subject: { Data: content.subject, Charset: "UTF-8" },
            Body: {
              Text: { Data: content.text, Charset: "UTF-8" },
              Html: { Data: content.html, Charset: "UTF-8" },
            },
          },
        },
      };
      if (opts.configurationSetName) payload.ConfigurationSetName = opts.configurationSetName;
      const body = JSON.stringify(payload);
      const bodyHash = sha256Hex(body);
      const targetUrl = new URL(`${baseUrl}${path}`);
      const { amzDate, dateStamp } = amzTimestamps(nowFn());

      const headersToSign: Record<string, string> = {
        "content-type": "application/json",
        host: targetUrl.host,
        "x-amz-content-sha256": bodyHash,
        "x-amz-date": amzDate,
      };
      if (creds.sessionToken) headersToSign["x-amz-security-token"] = creds.sessionToken;

      const sortedKeys = Object.keys(headersToSign).sort();
      const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k]}\n`).join("");
      const signedHeaders = sortedKeys.join(";");
      const canonicalRequest = ["POST", targetUrl.pathname, "", canonicalHeaders, signedHeaders, bodyHash].join("\n");
      const credentialScope = `${dateStamp}/${opts.region}/ses/aws4_request`;
      const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
      const signature = createHmac("sha256", deriveSesSigningKey(creds.secretAccessKey, dateStamp, opts.region))
        .update(stringToSign)
        .digest("hex");
      const authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

      try {
        const res = await doFetch(targetUrl.toString(), {
          method: "POST",
          headers: {
            ...headersToSign,
            authorization,
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          logInfo("account_email_sent", { outcome: message.kind });
          return "sent";
        }
        logError("account_email_failed", { outcome: message.kind, status: res.status });
        return "not_configured";
      } catch (err) {
        logError("account_email_failed", { outcome: message.kind, error_class: err instanceof Error ? err.name : typeof err });
        return "not_configured";
      }
    },
  };
}

/**
 * Builds the AWS SES account notifier from the environment, or returns null when SES is not enabled.
 *   EMAIL_PROVIDER          "ses" (or inferred when SES_REGION / AWS_SES_REGION is set and EMAIL_PROVIDER != "resend")
 *   SES_REGION              AWS SES region (fallback: AWS_SES_REGION, AWS_REGION)
 *   ACCOUNT_EMAIL_FROM      sender, e.g. `FigBloom <no-reply@figbloom.org>` (must be `@figbloom.org` in staging/production)
 *   ACCOUNT_LINK_BASE_URL   the web app's origin (https outside local/test)
 *   SES_CONFIGURATION_SET   optional SES configuration set name
 * Credentials: ECS task role (`containerCredentialsEndpointFromEnv`) when no static keys are set,
 * or static `SES_ACCESS_KEY_ID` + `SES_SECRET_ACCESS_KEY` (fallback `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`).
 */
export function sesNotifierFromEnv(env: NodeJS.ProcessEnv, appEnv: string): AccountNotifier | null {
  const providerChoice = env.EMAIL_PROVIDER?.trim().toLowerCase();
  if (providerChoice === "resend" || providerChoice === "off" || providerChoice === "none") return null;

  const explicitSesRegion = (env.SES_REGION ?? env.AWS_SES_REGION)?.trim() ?? "";
  const wantSes = providerChoice === "ses" || Boolean(explicitSesRegion);
  if (!wantSes) return null;

  const region = (explicitSesRegion || env.AWS_REGION?.trim()) ?? "";
  if (!REGION_PATTERN.test(region)) {
    throw new Error("Invalid API config: SES_REGION must be a valid AWS region when SES email is enabled.");
  }

  const from = env.ACCOUNT_EMAIL_FROM?.trim() ?? "";
  if (!FROM_PATTERN.test(from)) {
    throw new Error("Invalid API config: ACCOUNT_EMAIL_FROM must be an address or `Name <address>` when SES email is enabled.");
  }
  if (appEnv !== "local" && appEnv !== "test") {
    const addr = extractEmailAddress(from);
    if (!addr.endsWith("@figbloom.org")) {
      throw new Error("Invalid API config: ACCOUNT_EMAIL_FROM must be a verified @figbloom.org address in staging and production.");
    }
  }

  const rawBase = env.ACCOUNT_LINK_BASE_URL?.trim() ?? "";
  let base: URL;
  try {
    base = new URL(rawBase);
  } catch {
    throw new Error("Invalid API config: ACCOUNT_LINK_BASE_URL must be the web app's origin when SES email is enabled.");
  }
  if (base.origin !== rawBase.replace(/\/$/, "")) {
    throw new Error("Invalid API config: ACCOUNT_LINK_BASE_URL must be an origin only (scheme://host[:port], no path or query).");
  }
  if (appEnv !== "local" && appEnv !== "test" && base.protocol !== "https:") {
    throw new Error("Invalid API config: ACCOUNT_LINK_BASE_URL must be https outside local and test.");
  }

  const accessKeyId = (env.SES_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID)?.trim() || undefined;
  const secretAccessKey = (env.SES_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY)?.trim() || undefined;
  const sessionToken = (env.SES_SESSION_TOKEN ?? env.AWS_SESSION_TOKEN)?.trim() || undefined;
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new Error("Invalid API config: SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY must both be set or both omitted.");
  }
  const endpoint = containerCredentialsEndpointFromEnv(env);
  const credentialsProvider = !accessKeyId && endpoint ? sharedContainerCredentials(endpoint) : undefined;
  if (!accessKeyId && !credentialsProvider) {
    if (providerChoice === "ses" && appEnv !== "local" && appEnv !== "test") {
      throw new Error("Invalid API config: AWS task-role or SES credentials are required when EMAIL_PROVIDER=ses.");
    }
    if (!accessKeyId && !credentialsProvider) return null;
  }

  return createSesNotifier({
    region,
    from,
    linkBaseUrl: base.origin,
    configurationSetName: env.SES_CONFIGURATION_SET?.trim() || undefined,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    credentialsProvider,
    endpoint: env.SES_ENDPOINT?.trim() || undefined,
  });
}
