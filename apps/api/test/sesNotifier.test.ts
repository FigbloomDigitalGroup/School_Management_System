import { afterEach, describe, expect, it } from "vitest";
import { setLogSink } from "../src/log.js";
import type { AccountMessage } from "../src/modules/account/notifier.js";
import { createSesNotifier, sesNotifierFromEnv } from "../src/modules/account/sesNotifier.js";

const TOKEN = "tok_ses_abcdefghijklmnopqrstuvwxyz0123";
const BASE = "https://schoolmanagement.figbloom.org";

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return { calls, impl };
}

let restoreSink: (() => void) | null = null;
function captureLogs(): string[] {
  const lines: string[] = [];
  restoreSink = setLogSink((l) => lines.push(l));
  return lines;
}
afterEach(() => {
  restoreSink?.();
  restoreSink = null;
});

const invitation: AccountMessage = { kind: "invitation", email: "bursar@school.example", token: TOKEN, tenantId: "t1" };
const reset: AccountMessage = { kind: "password_reset", email: "head@school.example", token: TOKEN };

describe("account e-mail through AWS SES", () => {
  it("signs SES v2 outbound-emails with SigV4 and temporary task-role credentials", async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ MessageId: "ses_1" }), { status: 200 }));
    const n = createSesNotifier({
      region: "eu-west-1",
      from: "FigBloom <no-reply@figbloom.org>",
      linkBaseUrl: BASE,
      configurationSetName: "figbloom-transactional",
      credentialsProvider: async () => ({
        accessKeyId: "ASIA_TEST_KEY",
        secretAccessKey: "secret_test_key_for_sigv4",
        sessionToken: "session_tok_xyz",
        expiresAtMs: Date.now() + 300_000,
      }),
      now: () => new Date("2026-12-07T10:15:30.000Z"),
      fetchImpl: f.impl,
    });

    expect(await n.send(invitation)).toBe("sent");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
    const headers = f.calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-amz-date"]).toBe("20261207T101530Z");
    expect(headers["x-amz-security-token"]).toBe("session_tok_xyz");
    expect(headers.authorization).toContain("AWS4-HMAC-SHA256 Credential=ASIA_TEST_KEY/20261207/eu-west-1/ses/aws4_request");
    expect(headers.authorization).toContain("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token");
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body.FromEmailAddress).toBe("FigBloom <no-reply@figbloom.org>");
    expect(body.Destination.ToAddresses).toEqual(["bursar@school.example"]);
    expect(body.ConfigurationSetName).toBe("figbloom-transactional");
    expect(body.Content.Simple.Body.Text.Data).toContain(`${BASE}/accept-invite?token=${encodeURIComponent(TOKEN)}`);
  });

  it("returns not_configured when email is empty or SES rejects/errors, and never logs token or address", async () => {
    const lines = captureLogs();
    const refused = createSesNotifier({
      region: "eu-west-1",
      from: "no-reply@figbloom.org",
      linkBaseUrl: BASE,
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "secret",
      fetchImpl: fakeFetch(() => new Response(`bad ${TOKEN} ${invitation.email}`, { status: 400 })).impl,
    });
    expect(await refused.send({ ...invitation, email: "  " })).toBe("not_configured");
    expect(await refused.send(invitation)).toBe("not_configured");

    const failed = createSesNotifier({
      region: "eu-west-1",
      from: "no-reply@figbloom.org",
      linkBaseUrl: BASE,
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "secret",
      fetchImpl: (async () => {
        throw new Error(`network down for ${reset.email}`);
      }) as typeof fetch,
    });
    expect(await failed.send(reset)).toBe("not_configured");

    const all = lines.join("\n");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("school.example");
  });
});

describe("sesNotifierFromEnv", () => {
  const baseEnv = {
    EMAIL_PROVIDER: "ses",
    SES_REGION: "eu-west-1",
    ACCOUNT_EMAIL_FROM: "FigBloom <no-reply@figbloom.org>",
    ACCOUNT_LINK_BASE_URL: "https://schoolmanagement.figbloom.org",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
  };

  it("enables SES using ECS task-role credentials and rejects non-figbloom.org sender in production", () => {
    expect(sesNotifierFromEnv(baseEnv, "production")).not.toBeNull();
    expect(() =>
      sesNotifierFromEnv({ ...baseEnv, ACCOUNT_EMAIL_FROM: "FigBloom <no-reply@example.com>" }, "production"),
    ).toThrow(/ACCOUNT_EMAIL_FROM/);
  });

  it("returns null when SES is not selected", () => {
    expect(sesNotifierFromEnv({}, "production")).toBeNull();
    expect(sesNotifierFromEnv({ ...baseEnv, EMAIL_PROVIDER: "resend" }, "production")).toBeNull();
  });
});
