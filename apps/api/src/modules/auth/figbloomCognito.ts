import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import type { AppConfig } from "../../config.js";

export interface CognitoAttemptPayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  next: string;
  auto: boolean;
  iat: number;
}

export interface CognitoIdClaims {
  sub: string;
  email: string | null;
  emailVerified: boolean;
}

export const ATTEMPT_COOKIE_NAME = "figbloom_oidc_attempt";
export const AUTO_TRIED_COOKIE_NAME = "figbloom_auto_tried";
export const ATTEMPT_TTL_SECONDS = 600;
export const AUTO_TRIED_TTL_SECONDS = 300;
export const EXCHANGE_CODE_TTL_SECONDS = 60;

export function isCognitoConfigured(
  config: Pick<
    AppConfig,
    | "cognitoRegion"
    | "cognitoCustomersPoolId"
    | "cognitoCustomersDomain"
    | "schoolsWebClientId"
    | "schoolsWebClientSecret"
  >,
): boolean {
  return Boolean(
    config.cognitoRegion &&
      config.cognitoCustomersPoolId &&
      config.cognitoCustomersDomain &&
      config.schoolsWebClientId &&
      config.schoolsWebClientSecret,
  );
}

export function cognitoBaseUrl(
  config: Pick<AppConfig, "cognitoRegion" | "cognitoCustomersDomain">,
): string {
  const raw = (config.cognitoCustomersDomain ?? "").trim().replace(/\/+$/, "");
  if (raw.startsWith("https://") || raw.startsWith("http://")) return raw;
  if (raw.includes(".")) return `https://${raw}`;
  return `https://${raw}.auth.${config.cognitoRegion}.amazoncognito.com`;
}

export function cognitoIssuer(
  config: Pick<AppConfig, "cognitoRegion" | "cognitoCustomersPoolId">,
): string {
  return `https://cognito-idp.${config.cognitoRegion}.amazonaws.com/${config.cognitoCustomersPoolId}`;
}

export function cognitoJwksUrl(
  config: Pick<AppConfig, "cognitoRegion" | "cognitoCustomersPoolId">,
): string {
  return `${cognitoIssuer(config)}/.well-known/jwks.json`;
}

/** True when the text holds a C0 control character (0x00-0x1f) or DEL (0x7f). */
function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Only allows same-app relative paths; rejects protocol-relative `//`, backslashes,
 * control characters, and external URLs. Root `/` maps to `/signin`.
 */
export function safeFigbloomNext(raw: string | null | undefined): string {
  if (!raw) return "/signin";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "/" ||
    trimmed.length > 512 ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    hasControlCharacter(trimmed)
  ) {
    return "/signin";
  }
  return trimmed;
}

export function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function hashExchangeCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

function attemptKey(secret: string): Buffer {
  return createHmac("sha256", "figbloom-oidc-attempt-key-v1").update(secret, "utf8").digest();
}

export function signAttemptCookie(
  secret: string,
  payload: CognitoAttemptPayload,
): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", attemptKey(secret)).update(body, "utf8").digest("base64url");
  return `${body}.${sig}`;
}

export function verifyAttemptCookie(
  secret: string,
  cookieValue: string | undefined,
  nowMs: number = Date.now(),
): CognitoAttemptPayload | null {
  if (!cookieValue) return null;
  const dot = cookieValue.indexOf(".");
  if (dot <= 0 || dot >= cookieValue.length - 1) return null;
  const body = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = createHmac("sha256", attemptKey(secret)).update(body, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (
    typeof p.state !== "string" ||
    typeof p.nonce !== "string" ||
    typeof p.codeVerifier !== "string" ||
    typeof p.next !== "string" ||
    typeof p.auto !== "boolean" ||
    typeof p.iat !== "number"
  ) {
    return null;
  }
  const ageMs = nowMs - p.iat;
  if (ageMs < -30_000 || ageMs > ATTEMPT_TTL_SECONDS * 1000) return null;
  return {
    state: p.state,
    nonce: p.nonce,
    codeVerifier: p.codeVerifier,
    next: safeFigbloomNext(p.next),
    auto: p.auto,
    iat: p.iat,
  };
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: { maxAgeSeconds: number; path: string; secure: boolean },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path}`,
    `Max-Age=${Math.max(0, Math.trunc(opts.maxAgeSeconds))}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

interface JwkKey {
  kty: string;
  kid?: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

const jwksCache = new Map<string, { keys: JwkKey[]; fetchedAt: number }>();
const JWKS_CACHE_TTL_MS = 15 * 60_000;

export function clearJwksCacheForTests(): void {
  jwksCache.clear();
}

async function loadJwks(jwksUrl: string, fetchImpl: typeof fetch, nowMs: number, force = false): Promise<JwkKey[]> {
  const cached = jwksCache.get(jwksUrl);
  if (!force && cached && nowMs - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.keys;
  }
  const res = await fetchImpl(jwksUrl, { method: "GET", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`jwks_http_${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  if (!body || !Array.isArray(body.keys)) throw new Error("jwks_malformed");
  const keys = body.keys as JwkKey[];
  jwksCache.set(jwksUrl, { keys, fetchedAt: nowMs });
  return keys;
}

function decodeJwtPart(segment: string): Record<string, unknown> {
  const json = Buffer.from(segment, "base64url").toString("utf8");
  const parsed = JSON.parse(json) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("jwt_malformed");
  }
  return parsed as Record<string, unknown>;
}

export async function verifyCognitoIdToken(
  idToken: string,
  opts: {
    issuer: string;
    clientId: string;
    expectedNonce: string;
    jwksUrl: string;
    fetchImpl?: typeof fetch;
    nowMs?: number;
  },
): Promise<CognitoIdClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("jwt_parts");
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];
  const header = decodeJwtPart(headerSeg);
  if (header.alg !== "RS256") throw new Error("jwt_alg");
  const kid = typeof header.kid === "string" && header.kid.length > 0 ? header.kid : null;
  if (!kid) throw new Error("jwt_kid");

  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  let keys = await loadJwks(opts.jwksUrl, fetchImpl, nowMs, false);
  let jwk = keys.find((k) => k.kid === kid && k.kty === "RSA");
  if (!jwk) {
    keys = await loadJwks(opts.jwksUrl, fetchImpl, nowMs, true);
    jwk = keys.find((k) => k.kid === kid && k.kty === "RSA");
  }
  if (!jwk) throw new Error("jwt_unknown_kid");

  const keyObj = createPublicKey({ key: jwk as unknown as Record<string, string>, format: "jwk" });
  const sigBuf = Buffer.from(sigSeg, "base64url");
  const ok = verify("RSA-SHA256", Buffer.from(`${headerSeg}.${payloadSeg}`, "ascii"), keyObj, sigBuf);
  if (!ok) throw new Error("jwt_bad_sig");

  const claims = decodeJwtPart(payloadSeg);
  const nowSec = Math.floor(nowMs / 1000);
  if (claims.iss !== opts.issuer) throw new Error("jwt_iss");
  if (claims.aud !== opts.clientId) throw new Error("jwt_aud");
  if (claims.token_use !== "id") throw new Error("jwt_token_use");
  if (typeof claims.exp !== "number" || claims.exp <= nowSec - 30) throw new Error("jwt_expired");
  if (typeof claims.nonce !== "string" || !timingSafeStringEqual(claims.nonce, opts.expectedNonce)) {
    throw new Error("jwt_nonce");
  }
  if (typeof claims.sub !== "string" || !claims.sub.trim()) throw new Error("jwt_sub");

  return {
    sub: claims.sub.trim(),
    email: typeof claims.email === "string" && claims.email.trim() ? claims.email.trim().toLowerCase() : null,
    emailVerified: claims.email_verified === true,
  };
}

export async function exchangeCognitoCode(opts: {
  cognitoBase: string;
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<{ idToken: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`, "utf8").toString("base64");
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
  });
  const res = await fetchImpl(`${opts.cognitoBase}/oauth2/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form.toString(),
  });
  if (!res.ok) throw new Error(`token_http_${res.status}`);
  const data = (await res.json()) as { id_token?: unknown };
  if (!data || typeof data.id_token !== "string" || !data.id_token) {
    throw new Error("token_missing_id_token");
  }
  return { idToken: data.id_token };
}

export function buildFigbloomSignOutUrl(
  config: Pick<
    AppConfig,
    | "figbloomBarEnabled"
    | "figbloomPortalUrl"
    | "appPublicUrl"
    | "cognitoSignInEnabled"
    | "cognitoRegion"
    | "cognitoCustomersDomain"
    | "cognitoCustomersPoolId"
    | "schoolsWebClientId"
    | "schoolsWebClientSecret"
  >,
  authMethod: string | null | undefined,
): string | null {
  const signedOutReturn = `${config.appPublicUrl}/auth/figbloom/signed-out`;
  if (config.figbloomBarEnabled) {
    return `${config.figbloomPortalUrl}/auth/figbloom/sign-out?return=${encodeURIComponent(signedOutReturn)}`;
  }
  if (authMethod === "cognito" && config.cognitoSignInEnabled && isCognitoConfigured(config)) {
    const base = cognitoBaseUrl(config);
    return `${base}/logout?client_id=${encodeURIComponent(config.schoolsWebClientId!)}&logout_uri=${encodeURIComponent(signedOutReturn)}`;
  }
  return null;
}
