import { createHash, generateKeyPairSync, sign } from "node:crypto";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "../src/config.js";
import type { AppPool } from "../src/db/pool.js";
import { toClientError } from "../src/http/errors.js";
import { registerAuthRoutes } from "../src/http/routes/auth.js";
import { registerFigbloomAuthRoutes } from "../src/http/routes/figbloomAuth.js";
import {
  clearJwksCacheForTests,
  generatePkce,
  safeFigbloomNext,
  signAttemptCookie,
  verifyAttemptCookie,
  verifyCognitoIdToken,
} from "../src/modules/auth/figbloomCognito.js";
import { hashSessionToken } from "../src/modules/auth/session.js";

function baseConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    DATABASE_URL: "postgresql://figbloom_app:pw@127.0.0.1:5432/figbloom_test",
    COGNITO_SIGN_IN: "on",
    COGNITO_REGION: "eu-west-1",
    COGNITO_CUSTOMERS_POOL_ID: "eu-west-1_r7qAgJf1F",
    COGNITO_CUSTOMERS_DOMAIN: "figbloom",
    SCHOOLS_WEB_CLIENT_ID: "schools-web-test",
    SCHOOLS_WEB_CLIENT_SECRET: "schools-web-secret-value-at-least-32",
    APP_PUBLIC_URL: "https://schoolmanagement.figbloom.org",
    API_PUBLIC_URL: "https://sms-api.figbloom.org",
    FIGBLOOM_PORTAL_URL: "https://erp.figbloom.org",
    ...overrides,
  });
}

function makeSignedJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  kid: string,
  payload: Record<string, unknown>,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid }), "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = sign("RSA-SHA256", Buffer.from(`${header}.${body}`, "ascii"), privateKey).toString("base64url");
  return `${header}.${body}.${sig}`;
}

function mockPool(handler: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number } | Promise<{ rows: unknown[]; rowCount?: number }>): AppPool {
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      const upper = sql.trim().toUpperCase();
      if (upper === "BEGIN" || upper === "COMMIT" || upper === "ROLLBACK" || upper.startsWith("SELECT SET_CONFIG")) {
        return { rows: [], rowCount: 0 };
      }
      return handler(sql, params);
    },
    release: () => undefined,
  };
  return {
    connect: async () => client,
    query: client.query,
  } as unknown as AppPool;
}

function makeFastify(cfg: AppConfig) {
  const app = Fastify();
  app.decorate("appConfig", cfg);
  app.setErrorHandler((err, _req, reply) => {
    const mapped = toClientError(err);
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  return app;
}

describe("figbloomCognito & routes", () => {
  const apps: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    clearJwksCacheForTests();
    while (apps.length) await apps.pop()!.close();
  });

  it("generates S256 PKCE pairs and validates signed attempt cookies", () => {
    const pkce = generatePkce();
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(createHash("sha256").update(pkce.codeVerifier, "ascii").digest("base64url")).toBe(pkce.codeChallenge);

    const secret = "test-secret-key-at-least-32-characters-long";
    const nowMs = 1_800_000_000_000;
    const cookie = signAttemptCookie(secret, {
      state: "st-1",
      nonce: "nc-1",
      codeVerifier: pkce.codeVerifier,
      next: "/s/alliance/admin",
      auto: true,
      iat: nowMs,
    });

    expect(verifyAttemptCookie(secret, cookie, nowMs + 60_000)).toMatchObject({
      state: "st-1",
      nonce: "nc-1",
      next: "/s/alliance/admin",
      auto: true,
    });
    expect(verifyAttemptCookie(secret, `${cookie}tamper`, nowMs)).toBeNull();
    expect(verifyAttemptCookie(secret, cookie, nowMs + 601_000)).toBeNull();

    expect(safeFigbloomNext("/s/alliance/admin?tab=fees")).toBe("/s/alliance/admin?tab=fees");
    expect(safeFigbloomNext("/")).toBe("/signin");
    expect(safeFigbloomNext("//evil.example")).toBe("/signin");
    expect(safeFigbloomNext("https://evil.example")).toBe("/signin");
  });

  it("verifies RS256 Cognito ID tokens, checks claims/nonce, and refetches rotated JWKS kids", async () => {
    const kp1 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kp2 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk1 = { ...(kp1.publicKey.export({ format: "jwk" }) as Record<string, string>), kid: "k1", use: "sig" };
    const jwk2 = { ...(kp2.publicKey.export({ format: "jwk" }) as Record<string, string>), kid: "k2", use: "sig" };

    let jwksCalls = 0;
    const fetchMock = (async () => {
      jwksCalls += 1;
      const keys = jwksCalls === 1 ? [jwk1] : [jwk1, jwk2];
      return new Response(JSON.stringify({ keys }), { status: 200 });
    }) as typeof fetch;

    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const issuer = "https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_r7qAgJf1F";
    const clientId = "schools-web-test";
    const jwksUrl = `${issuer}/.well-known/jwks.json`;

    const validToken = makeSignedJwt(kp1.privateKey, "k1", {
      iss: issuer,
      aud: clientId,
      token_use: "id",
      exp: nowSec + 300,
      nonce: "nonce-123",
      sub: "cognito-sub-1",
      email: "Admin@School.KE",
      email_verified: true,
    });
    const claims = await verifyCognitoIdToken(validToken, {
      issuer,
      clientId,
      expectedNonce: "nonce-123",
      jwksUrl,
      fetchImpl: fetchMock,
      nowMs,
    });
    expect(claims).toEqual({ sub: "cognito-sub-1", email: "admin@school.ke", emailVerified: true });

    // Unknown kid triggers a single forced JWKS refetch.
    const rotatedToken = makeSignedJwt(kp2.privateKey, "k2", {
      iss: issuer,
      aud: clientId,
      token_use: "id",
      exp: nowSec + 300,
      nonce: "nonce-123",
      sub: "cognito-sub-2",
    });
    const rotated = await verifyCognitoIdToken(rotatedToken, {
      issuer,
      clientId,
      expectedNonce: "nonce-123",
      jwksUrl,
      fetchImpl: fetchMock,
      nowMs,
    });
    expect(rotated.sub).toBe("cognito-sub-2");
    expect(jwksCalls).toBe(2);

    const wrongNonce = makeSignedJwt(kp1.privateKey, "k1", {
      iss: issuer,
      aud: clientId,
      token_use: "id",
      exp: nowSec + 300,
      nonce: "bad-nonce",
      sub: "cognito-sub-1",
    });
    await expect(
      verifyCognitoIdToken(wrongNonce, { issuer, clientId, expectedNonce: "nonce-123", jwksUrl, fetchImpl: fetchMock, nowMs }),
    ).rejects.toThrow("jwt_nonce");

    const accessUse = makeSignedJwt(kp1.privateKey, "k1", {
      iss: issuer,
      aud: clientId,
      token_use: "access",
      exp: nowSec + 300,
      nonce: "nonce-123",
      sub: "cognito-sub-1",
    });
    await expect(
      verifyCognitoIdToken(accessUse, { issuer, clientId, expectedNonce: "nonce-123", jwksUrl, fetchImpl: fetchMock, nowMs }),
    ).rejects.toThrow("jwt_token_use");
  });

  it("handles /config, /start (manual, auto=1, Sec-Purpose prefetch 204, anti-loop, in-flight) and forgot-password return", async () => {
    const cfg = baseConfig({ FIGBLOOM_BAR: "on" });
    const app = makeFastify(cfg);
    await registerFigbloomAuthRoutes(app, mockPool(() => ({ rows: [] })), cfg);
    apps.push(app);

    const cfgRes = await app.inject({ method: "GET", url: "/v1/auth/figbloom/config" });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json()).toEqual({
      cognitoSignIn: true,
      passwordSignIn: true,
      autoSignIn: true,
      barEnabled: true,
      portalUrl: "https://erp.figbloom.org",
      startUrl: "https://sms-api.figbloom.org/v1/auth/figbloom/start",
    });

    // Prefetch gets 204 with zero Set-Cookie headers.
    const prefetchRes = await app.inject({
      method: "GET",
      url: "/v1/auth/figbloom/start?auto=1&next=/s/alliance",
      headers: { "sec-purpose": "prefetch;prerender" },
    });
    expect(prefetchRes.statusCode).toBe(204);
    expect(prefetchRes.headers["set-cookie"]).toBeUndefined();

    // Auto sign-in redirects with prompt=none and sets attempt + figbloom_auto_tried cookies.
    const autoRes = await app.inject({
      method: "GET",
      url: "/v1/auth/figbloom/start?auto=1&next=/s/alliance",
    });
    expect(autoRes.statusCode).toBe(302);
    const loc = new URL(String(autoRes.headers.location));
    expect(loc.origin).toBe("https://figbloom.auth.eu-west-1.amazoncognito.com");
    expect(loc.searchParams.get("prompt")).toBe("none");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://sms-api.figbloom.org/v1/auth/figbloom/callback");
    const setCookies = autoRes.headers["set-cookie"] as string[];
    expect(setCookies.some((c) => c.startsWith("figbloom_oidc_attempt="))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("figbloom_auto_tried=1"))).toBe(true);

    // Repeating auto=1 with figbloom_auto_tried goes to /signin without looping back to Cognito.
    const loopGuardRes = await app.inject({
      method: "GET",
      url: "/v1/auth/figbloom/start?auto=1&next=/s/alliance",
      headers: { cookie: "figbloom_auto_tried=1" },
    });
    expect(loopGuardRes.statusCode).toBe(302);
    expect(loopGuardRes.headers.location).toBe("https://schoolmanagement.figbloom.org/signin?next=%2Fs%2Falliance");

    // In-flight manual sign-in attempt is never overwritten by auto=1.
    const manualCookie = signAttemptCookie(cfg.sessionMintHmacKey!, {
      state: "manual-state",
      nonce: "manual-nonce",
      codeVerifier: "manual-verifier",
      next: "/signin",
      auto: false,
      iat: Date.now(),
    });
    const inFlightRes = await app.inject({
      method: "GET",
      url: "/v1/auth/figbloom/start?auto=1&next=/s/alliance",
      headers: { cookie: `figbloom_oidc_attempt=${encodeURIComponent(manualCookie)}` },
    });
    expect(inFlightRes.statusCode).toBe(302);
    expect(inFlightRes.headers.location).toBe("https://schoolmanagement.figbloom.org/signin?next=%2Fs%2Falliance");
    expect(inFlightRes.headers["set-cookie"]).toBeUndefined();

    // Forgot-password return (no state/code/error) restarts start flow cleanly.
    const forgotRes = await app.inject({ method: "GET", url: "/v1/auth/figbloom/callback" });
    expect(forgotRes.statusCode).toBe(302);
    expect(forgotRes.headers.location).toBe("https://sms-api.figbloom.org/v1/auth/figbloom/start");
  });

  it("completes callback -> exchange code -> /exchange session, and rejects learners on callback", async () => {
    const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(kp.publicKey.export({ format: "jwk" }) as Record<string, string>), kid: "k1", use: "sig" };
    const cfg = baseConfig({ PLATFORM_MEMBERS: "on" });
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const issuer = "https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_r7qAgJf1F";

    const storedExchanges = new Map<string, { user_id: string; identity_sub: string; next_path: string }>();
    let resolveOutcome: { outcome: string; user_id: string; email: string | null; linked_now: boolean } = {
      outcome: "ok",
      user_id: "11111111-1111-4111-8111-111111111111",
      email: "staff@school.ke",
      linked_now: true,
    };
    let markedCognito = false;

    const pool = mockPool((sql, params) => {
      if (sql.includes("auth_resolve_figbloom_staff_user")) return { rows: [{ res: resolveOutcome }] };
      if (sql.includes("FROM school_memberships sm")) return { rows: [{ tenant_id: "22222222-2222-4222-8222-222222222222", role: "school_admin" }] };
      if (sql.includes("auth_create_figbloom_exchange")) {
        storedExchanges.set(String(params[0]), {
          user_id: String(params[1]),
          identity_sub: String(params[2]),
          next_path: String(params[3]),
        });
        return { rows: [] };
      }
      if (sql.includes("auth_consume_figbloom_exchange")) {
        const hit = storedExchanges.get(String(params[0]));
        storedExchanges.delete(String(params[0]));
        return { rows: hit ? [hit] : [] };
      }
      if (sql.includes("FROM school_memberships m")) {
        return { rows: [{ tenant_id: "22222222-2222-4222-8222-222222222222", role: "school_admin", login_id: null, tenant_status: "active" }] };
      }
      if (sql.includes("FROM organization_memberships")) return { rows: [] };
      if (sql.includes("auth_mint_session")) {
        return {
          rows: [{
            id: "33333333-3333-4333-8333-333333333333",
            user_id: "11111111-1111-4111-8111-111111111111",
            active_tenant_id: "22222222-2222-4222-8222-222222222222",
            active_organization_id: null,
            expires_at: new Date(nowMs + 3600_000),
            revoked_at: null,
          }],
        };
      }
      if (sql.includes("auth_mark_session_cognito")) {
        markedCognito = true;
        return { rows: [{ auth_mark_session_cognito: true }] };
      }
      if (sql.includes("FROM users u")) {
        return {
          rows: [{
            id: "11111111-1111-4111-8111-111111111111",
            full_name: "Staff Member",
            email: "staff@school.ke",
            phone: null,
            second_phone: null,
            avatar_object_id: null,
            must_change_password: false,
            status: "active",
            platform_role: null,
          }],
        };
      }
      return { rows: [] };
    });

    const nonce = "nonce-cb-1";
    const state = "state-cb-1";
    const idToken = makeSignedJwt(kp.privateKey, "k1", {
      iss: issuer,
      aud: "schools-web-test",
      token_use: "id",
      exp: nowSec + 300,
      nonce,
      sub: "cognito-sub-staff",
      email: "staff@school.ke",
      email_verified: true,
    });

    const fetchMock = (async (url: string) => {
      if (url.endsWith("/oauth2/token")) {
        return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
      }
      if (url.endsWith("/jwks.json")) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeFastify(cfg);
    await registerFigbloomAuthRoutes(app, pool, cfg, { fetch: fetchMock, now: () => nowMs });
    apps.push(app);

    const attempt = signAttemptCookie(cfg.sessionMintHmacKey!, {
      state,
      nonce,
      codeVerifier: "verifier-1",
      next: "/s/alliance/admin",
      auto: true,
      iat: nowMs,
    });

    // Silent prompt=none login_required lands quietly on /signin without error banner.
    const silentRes = await app.inject({
      method: "GET",
      url: `/v1/auth/figbloom/callback?error=login_required&state=${state}`,
      headers: { cookie: `figbloom_oidc_attempt=${encodeURIComponent(attempt)}` },
    });
    expect(silentRes.statusCode).toBe(302);
    expect(silentRes.headers.location).toBe("https://schoolmanagement.figbloom.org/signin?next=%2Fs%2Falliance%2Fadmin");

    // Non-staff / learner resolution is refused cleanly with use_school_login.
    resolveOutcome = { outcome: "not_staff", user_id: "99999999-9999-4999-8999-999999999999", email: null, linked_now: false };
    const learnerRes = await app.inject({
      method: "GET",
      url: `/v1/auth/figbloom/callback?code=auth-code-1&state=${state}`,
      headers: { cookie: `figbloom_oidc_attempt=${encodeURIComponent(attempt)}` },
    });
    expect(learnerRes.statusCode).toBe(302);
    expect(learnerRes.headers.location).toBe("https://schoolmanagement.figbloom.org/signin?figbloom_error=use_school_login");

    // Valid staff resolution mints a single-use exchange fragment and exchanges cleanly.
    resolveOutcome = { outcome: "ok", user_id: "11111111-1111-4111-8111-111111111111", email: "staff@school.ke", linked_now: true };
    const okCb = await app.inject({
      method: "GET",
      url: `/v1/auth/figbloom/callback?code=auth-code-2&state=${state}`,
      headers: { cookie: `figbloom_oidc_attempt=${encodeURIComponent(attempt)}` },
    });
    expect(okCb.statusCode).toBe(302);
    const cbTarget = String(okCb.headers.location);
    expect(cbTarget.startsWith("https://schoolmanagement.figbloom.org/auth/figbloom/callback#exchange=")).toBe(true);
    const exchangeCode = decodeURIComponent(cbTarget.split("#exchange=")[1]!);

    const exRes = await app.inject({
      method: "POST",
      url: "/v1/auth/figbloom/exchange",
      payload: { code: exchangeCode },
    });
    expect(exRes.statusCode).toBe(200);
    expect(exRes.json()).toMatchObject({
      activeTenantId: "22222222-2222-4222-8222-222222222222",
      next: "/s/alliance/admin",
      user: { id: "11111111-1111-4111-8111-111111111111" },
    });
    expect(markedCognito).toBe(true);

    // Replay of consumed exchange code returns 401.
    const replayRes = await app.inject({
      method: "POST",
      url: "/v1/auth/figbloom/exchange",
      payload: { code: exchangeCode },
    });
    expect(replayRes.statusCode).toBe(401);
  });

  it("handles POST /switch-account (eligible vs non-staff) and POST /logout figbloomSignOutUrl", async () => {
    const cfg = baseConfig({ FIGBLOOM_BAR: "off" });
    const rawToken = "bearer-token-for-switch-and-logout-test";
    const tokenHash = hashSessionToken(rawToken);
    let canSwitch = false;
    let revokedCount = 0;

    const pool = mockPool((sql) => {
      if (sql.includes("auth_touch_session")) {
        return {
          rows: [{
            id: "33333333-3333-4333-8333-333333333333",
            user_id: "11111111-1111-4111-8111-111111111111",
            active_tenant_id: "22222222-2222-4222-8222-222222222222",
            active_organization_id: null,
            expires_at: new Date(Date.now() + 3600_000),
            revoked_at: null,
            token_hash: tokenHash,
          }],
        };
      }
      if (sql.includes("FROM users u")) {
        return {
          rows: [{
            id: "11111111-1111-4111-8111-111111111111",
            status: "active",
            email: "staff@school.ke",
            full_name: "Staff Member",
            must_change_password: false,
            phone: null,
          }],
        };
      }
      if (sql.includes("auth_mfa_state")) {
        return { rows: [{ required: false, assured: true, enrolled: false }] };
      }
      if (sql.includes("auth_can_switch_figbloom_account")) {
        return { rows: [{ ok: canSwitch }] };
      }
      if (sql.includes("auth_revoke_session")) {
        revokedCount += 1;
        return { rows: [] };
      }
      if (sql.includes("auth_figbloom_session_context")) {
        return { rows: [{ ctx: { auth_method: "cognito", identity_sub: "sub-1", platform_tenant_id: null } }] };
      }
      return { rows: [] };
    });

    const app = makeFastify(cfg);
    await registerAuthRoutes(app, pool, cfg);
    await registerFigbloomAuthRoutes(app, pool, cfg);
    apps.push(app);

    // Non-eligible target sub stays without revoking session.
    const stayRes = await app.inject({
      method: "POST",
      url: "/v1/auth/figbloom/switch-account",
      headers: { authorization: `Bearer ${rawToken}` },
      payload: { portalSub: "unknown-sub", next: "/s/alliance" },
    });
    expect(stayRes.statusCode).toBe(200);
    expect(stayRes.json()).toEqual({ action: "stay" });
    expect(revokedCount).toBe(0);

    // Eligible portal sub revokes only current session and returns auto=1 redirect.
    canSwitch = true;
    const switchRes = await app.inject({
      method: "POST",
      url: "/v1/auth/figbloom/switch-account",
      headers: { authorization: `Bearer ${rawToken}` },
      payload: { portalSub: "portal-staff-sub", next: "/s/alliance/admin" },
    });
    expect(switchRes.statusCode).toBe(200);
    expect(switchRes.json()).toEqual({
      action: "switch",
      redirectUrl: "https://sms-api.figbloom.org/v1/auth/figbloom/start?auto=1&next=%2Fs%2Falliance%2Fadmin",
    });
    expect(revokedCount).toBe(1);

    // Logout on Cognito session returns Cognito logout URL when FIGBLOOM_BAR=off.
    const logoutRes = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(logoutRes.json()).toEqual({
      ok: true,
      figbloomSignOutUrl:
        "https://figbloom.auth.eu-west-1.amazoncognito.com/logout?client_id=schools-web-test&logout_uri=https%3A%2F%2Fschoolmanagement.figbloom.org%2Fauth%2Ffigbloom%2Fsigned-out",
    });
  });
});
