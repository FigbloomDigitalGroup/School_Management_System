import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { withIdentityAccess } from "../../db/identityAccess.js";
import type { AppPool } from "../../db/pool.js";
import { logWarn } from "../../log.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import {
  ATTEMPT_COOKIE_NAME,
  ATTEMPT_TTL_SECONDS,
  AUTO_TRIED_COOKIE_NAME,
  AUTO_TRIED_TTL_SECONDS,
  EXCHANGE_CODE_TTL_SECONDS,
  cognitoBaseUrl,
  cognitoIssuer,
  cognitoJwksUrl,
  exchangeCognitoCode,
  generatePkce,
  hashExchangeCode,
  isCognitoConfigured,
  parseCookieHeader,
  safeFigbloomNext,
  serializeCookie,
  signAttemptCookie,
  timingSafeStringEqual,
  verifyAttemptCookie,
  verifyCognitoIdToken,
} from "../../modules/auth/figbloomCognito.js";
import { consumeAuthToken } from "../../modules/auth/rateLimit.js";
import { rateLimitBucketForIp } from "../../modules/auth/rateLimitBuckets.js";
import { completeCognitoLogin, logout } from "../../modules/auth/service.js";
import { sessionMintHmacKey } from "../../modules/auth/sessionProof.js";
import { enqueueAllStaffMembershipsForUser } from "../../platform/platformMembers.js";
import { clientIp } from "../clientIp.js";
import { notFound, unauthorized } from "../errors.js";
import { requireSessionAuth } from "../middleware/authContext.js";
import { parseOrThrow } from "../validation.js";

const COOKIE_PATH = "/v1/auth/figbloom";
const ACCOUNT_SWITCHED_COOKIE = "figbloom_account_switched";

const CALLBACK_FAILURE_RATE = {
  authRateCapacity: 20,
  authRateRefill: 20,
  authRateIntervalMs: 900_000,
} as const;

const ExchangeBodySchema = z.strictObject({
  code: z.string().min(16).max(256),
});

const SwitchAccountBodySchema = z.strictObject({
  portalSub: z.string().trim().min(1).max(256),
  next: z.string().max(512).optional(),
});

export interface FigbloomAuthDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

function resolveApiBase(config: AppConfig, request: FastifyRequest): string {
  if (config.apiPublicUrl) return config.apiPublicUrl;
  const host = request.headers.host;
  if (host) return `${request.protocol}://${host}`;
  return `http://${config.host}:${config.port}`;
}

function isSecureCookie(config: AppConfig): boolean {
  return (
    config.appEnv === "staging" ||
    config.appEnv === "production" ||
    Boolean(config.apiPublicUrl?.startsWith("https://"))
  );
}

function isPrefetchRequest(request: FastifyRequest): boolean {
  const secPurpose = String(request.headers["sec-purpose"] ?? "").toLowerCase();
  const purpose = String(request.headers["purpose"] ?? "").toLowerCase();
  return (
    secPurpose.includes("prefetch") ||
    secPurpose.includes("prerender") ||
    purpose.includes("prefetch")
  );
}

export async function registerFigbloomAuthRoutes(
  app: FastifyInstance,
  pool: AppPool,
  config: AppConfig,
  deps: FigbloomAuthDeps = {},
): Promise<void> {
  const fetchImpl = deps.fetch ?? fetch;
  const nowFn = deps.now ?? Date.now;
  const cognitoReady = () => config.cognitoSignInEnabled && isCognitoConfigured(config);

  app.get("/v1/auth/figbloom/config", async (request) => {
    const enabled = cognitoReady();
    const apiBase = resolveApiBase(config, request);
    return {
      cognitoSignIn: enabled,
      passwordSignIn: enabled ? config.passwordSignInEnabled : true,
      autoSignIn: enabled && config.figbloomAutoSignInEnabled,
      barEnabled: config.figbloomBarEnabled,
      portalUrl: config.figbloomPortalUrl,
      startUrl: enabled ? `${apiBase}/v1/auth/figbloom/start` : null,
    };
  });

  app.get("/v1/auth/figbloom/start", async (request, reply) => {
    if (!cognitoReady()) throw notFound("Not found");
    const q = (request.query ?? {}) as Record<string, unknown>;
    const auto = q.auto === "1" || q.auto === "true";
    const next = safeFigbloomNext(typeof q.next === "string" ? q.next : null);
    const nowMs = nowFn();
    const secret = sessionMintHmacKey(config);
    const secure = isSecureCookie(config);
    const cookies = parseCookieHeader(request.headers.cookie);

    if (auto) {
      if (isPrefetchRequest(request) || !config.figbloomAutoSignInEnabled) {
        return reply.code(204).send();
      }
      if (cookies[AUTO_TRIED_COOKIE_NAME]) {
        return reply.redirect(
          `${config.appPublicUrl}/signin?next=${encodeURIComponent(next)}`,
          302,
        );
      }
      const inFlight = verifyAttemptCookie(secret, cookies[ATTEMPT_COOKIE_NAME], nowMs);
      if (inFlight && !inFlight.auto) {
        return reply.redirect(
          `${config.appPublicUrl}/signin?next=${encodeURIComponent(next)}`,
          302,
        );
      }
    }

    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const { codeVerifier, codeChallenge } = generatePkce();
    const signedAttempt = signAttemptCookie(secret, {
      state,
      nonce,
      codeVerifier,
      next,
      auto,
      iat: nowMs,
    });

    const setCookies = [
      serializeCookie(ATTEMPT_COOKIE_NAME, signedAttempt, {
        maxAgeSeconds: ATTEMPT_TTL_SECONDS,
        path: COOKIE_PATH,
        secure,
      }),
    ];
    if (auto) {
      setCookies.push(
        serializeCookie(AUTO_TRIED_COOKIE_NAME, "1", {
          maxAgeSeconds: AUTO_TRIED_TTL_SECONDS,
          path: COOKIE_PATH,
          secure,
        }),
      );
    }

    const apiBase = resolveApiBase(config, request);
    const authorize = new URL(`${cognitoBaseUrl(config)}/oauth2/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", config.schoolsWebClientId!);
    authorize.searchParams.set("redirect_uri", `${apiBase}/v1/auth/figbloom/callback`);
    authorize.searchParams.set("scope", "openid email profile");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("nonce", nonce);
    authorize.searchParams.set("code_challenge", codeChallenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    if (auto) authorize.searchParams.set("prompt", "none");

    reply.header("Set-Cookie", setCookies);
    return reply.redirect(authorize.toString(), 302);
  });

  app.get("/v1/auth/figbloom/callback", async (request, reply) => {
    if (!cognitoReady()) throw notFound("Not found");
    const q = (request.query ?? {}) as Record<string, unknown>;
    const code = typeof q.code === "string" ? q.code.trim() : "";
    const state = typeof q.state === "string" ? q.state.trim() : "";
    const oauthError = typeof q.error === "string" ? q.error.trim() : "";

    const apiBase = resolveApiBase(config, request);
    const secure = isSecureCookie(config);
    const nowMs = nowFn();

    // Return from Cognito's "Forgot password" link sends no state, code, or error.
    if (!code && !state && !oauthError) {
      return reply.redirect(`${apiBase}/v1/auth/figbloom/start`, 302);
    }

    const clearAttemptCookie = serializeCookie(ATTEMPT_COOKIE_NAME, "", {
      maxAgeSeconds: 0,
      path: COOKIE_PATH,
      secure,
    });
    const clearAutoTriedCookie = serializeCookie(AUTO_TRIED_COOKIE_NAME, "", {
      maxAgeSeconds: 0,
      path: COOKIE_PATH,
      secure,
    });

    const cookies = parseCookieHeader(request.headers.cookie);
    const secret = sessionMintHmacKey(config);
    const attempt = verifyAttemptCookie(secret, cookies[ATTEMPT_COOKIE_NAME], nowMs);

    if (oauthError) {
      reply.header("Set-Cookie", [clearAttemptCookie]);
      if (
        attempt?.auto &&
        (oauthError === "login_required" ||
          oauthError === "interaction_required" ||
          oauthError === "consent_required")
      ) {
        return reply.redirect(
          `${config.appPublicUrl}/signin?next=${encodeURIComponent(attempt.next)}`,
          302,
        );
      }
      logWarn("figbloom_callback_error", { reason: oauthError.slice(0, 64) });
      return reply.redirect(
        `${config.appPublicUrl}/signin?figbloom_error=sign_in_failed&next=${encodeURIComponent(attempt?.next ?? "/signin")}`,
        302,
      );
    }

    const ip = clientIp(request);
    if (!attempt || !code || !state || !timingSafeStringEqual(state, attempt.state)) {
      await withIdentityAccess(pool, async (db) => {
        await consumeAuthToken(
          db,
          CALLBACK_FAILURE_RATE,
          rateLimitBucketForIp("figbloom:callback:fail:ip", ip),
        );
        await recordSecurityEvent(db, {
          eventType: "auth.login.failure",
          detail: { method: "cognito", reason: attempt ? "state_mismatch" : "missing_attempt" },
          ip,
        });
      });
      reply.header("Set-Cookie", [clearAttemptCookie]);
      return reply.redirect(`${config.appPublicUrl}/signin?figbloom_error=sign_in_failed`, 302);
    }

    let claims;
    try {
      const tokens = await exchangeCognitoCode({
        cognitoBase: cognitoBaseUrl(config),
        clientId: config.schoolsWebClientId!,
        clientSecret: config.schoolsWebClientSecret!,
        code,
        codeVerifier: attempt.codeVerifier,
        redirectUri: `${apiBase}/v1/auth/figbloom/callback`,
        fetchImpl,
      });
      claims = await verifyCognitoIdToken(tokens.idToken, {
        issuer: cognitoIssuer(config),
        clientId: config.schoolsWebClientId!,
        expectedNonce: attempt.nonce,
        jwksUrl: cognitoJwksUrl(config),
        fetchImpl,
        nowMs,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 64) : "token_verify_failed";
      await withIdentityAccess(pool, async (db) => {
        await consumeAuthToken(
          db,
          CALLBACK_FAILURE_RATE,
          rateLimitBucketForIp("figbloom:callback:fail:ip", ip),
        );
        await recordSecurityEvent(db, {
          eventType: "auth.login.failure",
          detail: { method: "cognito", reason },
          ip,
        });
      });
      logWarn("figbloom_token_verify_failed", { reason });
      reply.header("Set-Cookie", [clearAttemptCookie]);
      return reply.redirect(`${config.appPublicUrl}/signin?figbloom_error=sign_in_failed`, 302);
    }

    const resolved = await withIdentityAccess(pool, async (db) => {
      const res = await db.query<{
        res: { outcome: string; user_id?: string; email?: string | null; linked_now?: boolean };
      }>(
        `SELECT public.auth_resolve_figbloom_staff_user($1::text, $2::text, $3::boolean) AS res`,
        [claims.sub, claims.email, claims.emailVerified],
      );
      const out = res.rows[0]?.res ?? { outcome: "not_found" };
      if (out.outcome !== "ok" || !out.user_id) {
        await recordSecurityEvent(db, {
          eventType: "auth.login.failure",
          actorUserId: out.user_id ?? null,
          detail: { method: "cognito", reason: out.outcome },
          ip,
        });
        return out;
      }

      if (out.linked_now) {
        await recordSecurityEvent(db, {
          eventType: "auth.cognito.link",
          actorUserId: out.user_id,
          detail: { via: "cognito_signin" },
          ip,
        });
        if (config.platformMembersEnabled) {
          // The link is already stored; a failed member sync must not stop the sign-in, but it must not vanish either.
          await enqueueAllStaffMembershipsForUser(db, out.user_id).catch((err: unknown) => {
            logWarn("figbloom_member_enqueue_failed", { error_class: err instanceof Error ? err.name : typeof err });
            return 0;
          });
        }
      }

      const exchangeCode = randomBytes(32).toString("base64url");
      const expiresAt = new Date(nowMs + EXCHANGE_CODE_TTL_SECONDS * 1000);
      await db.query(
        `SELECT public.auth_create_figbloom_exchange($1::text, $2::uuid, $3::text, $4::text, $5::timestamptz)`,
        [hashExchangeCode(exchangeCode), out.user_id, claims.sub, attempt.next, expiresAt],
      );
      return { ...out, exchangeCode };
    });

    if (resolved.outcome !== "ok" || !("exchangeCode" in resolved) || !resolved.exchangeCode) {
      reply.header("Set-Cookie", [clearAttemptCookie]);
      const errParam = resolved.outcome === "not_staff" ? "use_school_login" : "no_account";
      return reply.redirect(`${config.appPublicUrl}/signin?figbloom_error=${errParam}`, 302);
    }

    reply.header("Set-Cookie", [clearAttemptCookie, clearAutoTriedCookie]);
    return reply.redirect(
      `${config.appPublicUrl}/auth/figbloom/callback#exchange=${encodeURIComponent(resolved.exchangeCode)}`,
      302,
    );
  });

  app.post("/v1/auth/figbloom/exchange", async (request, reply) => {
    const parsed = parseOrThrow(ExchangeBodySchema, request.body, "Invalid exchange payload");
    const ip = clientIp(request);
    const consumed = await withIdentityAccess(pool, async (db) => {
      const r = await db.query<{ user_id: string; identity_sub: string; next_path: string }>(
        `SELECT user_id, identity_sub, next_path FROM public.auth_consume_figbloom_exchange($1::text)`,
        [hashExchangeCode(parsed.code)],
      );
      return r.rows[0] ?? null;
    });
    if (!consumed) {
      throw unauthorized("Invalid or expired sign-in exchange code");
    }
    const login = await completeCognitoLogin(pool, config, {
      userId: consumed.user_id,
      ip,
      userAgent: request.headers["user-agent"] ?? null,
    });
    return reply.send({
      token: login.token,
      expiresAt: login.session.expires_at,
      user: login.user,
      activeTenantId: login.session.active_tenant_id,
      next: safeFigbloomNext(consumed.next_path),
    });
  });

  app.post("/v1/auth/figbloom/switch-account", async (request, reply) => {
    const body = parseOrThrow(SwitchAccountBodySchema, request.body, "Invalid switch-account payload");
    const ip = clientIp(request);
    const originHeader = typeof request.headers.origin === "string" ? request.headers.origin : null;

    const result = await withIdentityAccess(
      pool,
      async (db) => {
        const auth = await requireSessionAuth(db, request);
        if (!cognitoReady() || !config.figbloomAutoSignInEnabled) {
          return { action: "stay" as const };
        }
        if (originHeader) {
          const allowed = new Set([config.appPublicUrl, ...config.corsAllowedOrigins]);
          if (!allowed.has(originHeader)) return { action: "stay" as const };
        }
        const cookies = parseCookieHeader(request.headers.cookie);
        if (cookies[ACCOUNT_SWITCHED_COOKIE]) {
          return { action: "stay" as const };
        }
        const canRes = await db.query<{ ok: boolean }>(
          `SELECT public.auth_can_switch_figbloom_account($1::text) AS ok`,
          [body.portalSub],
        );
        if (canRes.rows[0]?.ok !== true) {
          return { action: "stay" as const };
        }
        await logout(db, config, auth.session, ip);
        await recordSecurityEvent(db, {
          eventType: "auth.cognito.switch_account",
          actorUserId: auth.user.id,
          tenantId: auth.session.active_tenant_id,
          detail: { via: "figbloom_bar" },
          ip,
        });
        return {
          action: "switch" as const,
          redirectUrl: `${resolveApiBase(config, request)}/v1/auth/figbloom/start?auto=1&next=${encodeURIComponent(safeFigbloomNext(body.next))}`,
        };
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );

    if (result.action === "switch") {
      reply.header("Set-Cookie", [
        serializeCookie(ACCOUNT_SWITCHED_COOKIE, "1", {
          maxAgeSeconds: 300,
          path: COOKIE_PATH,
          secure: isSecureCookie(config),
        }),
      ]);
    }
    return reply.send(result);
  });
}
