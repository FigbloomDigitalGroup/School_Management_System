/**
 * The safety net of the Kijani Ridge demo seeder: every request the seeder sends is checked HERE, on the wire (the
 * checked `fetch` is handed to the API client), so a module cannot get around it by accident.
 *
 * What it guarantees, for a run against ANY API (local rehearsal or production):
 *   - nothing is deleted (no DELETE, ever);
 *   - writes go only to ONE school, the one the run verified is "Kijani Ridge Academy" (slug kijani-ridge);
 *   - nothing is sent to anyone: no invitations, no account or password calls, no M-Pesa prompts, no "send invoice /
 *     report card" calls, no chat, no notification calls; announcements may only use the `in_app` channel;
 *   - no real contact detail goes in: an e-mail must be null or end in @kijaniridge-demo.invalid (RFC 2606), a phone must
 *     be null or look like +254 000 NNN NNN (no Kenyan number starts with 0 after the country code, so none can reach a
 *     person).
 *
 * It is pure (no network, no clock) so it has a unit test, guard.test.ts.
 */

export const DEMO_SLUG = "kijani-ridge";
export const DEMO_SCHOOL_NAME = "Kijani Ridge Academy";
export const DEMO_EMAIL_DOMAIN = "kijaniridge-demo.invalid";

/** Sign-in calls the run makes as the head teacher (the only non-school writes it may do). */
const AUTH_WRITES = new Set(["POST /v1/auth/login/email", "POST /v1/auth/mfa/challenge", "POST /v1/auth/reauth", "POST /v1/auth/logout"]);

/** Paths under /v1/tenants/<id> (shown without that prefix) a run must never WRITE to. A match refuses the call. */
const DENIED: Array<[RegExp, string]> = [
  [/^\/invitations(\/|$)/, "invitations e-mail people"],
  [/^\/guardians\/[^/]+\/invitations/, "guardian invitations e-mail or text people"],
  [/^\/guardian-invitations/, "guardian invitations"],
  [/^\/bulk-/, "bulk invitation / account calls"],
  [/^\/learners\/[^/]+\/student-account/, "student accounts (logins)"],
  [/^\/members(\/|$)/, "memberships and password resets"],
  [/^\/finance\/mpesa(\/|$)/, "M-Pesa prompts reach a phone"],
  [/^\/finance\/invoices\/[^/]+\/send/, "sends an invoice"],
  [/^\/finance\/terms\/[^/]+\/invoices\/send/, "sends every invoice of a term"],
  [/^\/report-cards\/[^/]+\/send/, "sends a report card"],
  [/^\/notifications(\/|$)/, "notification calls"],
  [/^\/chat(\/|$)/, "chat messages notify people"],
  [/^\/live-classes(\/|$)/, "live classes"],
  [/^\/ai(\/|$)/, "AI calls"],
  [/^\/finance\/ai-helper(\/|$)/, "AI helper settings"],
  [/^\/reports\/exports(\/|$)/, "report exports"],
  [/^\/storage(\/|$)/, "file uploads"],
];

export interface GuardState {
  /** Set once the run has read /school-profile and checked the school is the demo school. */
  verifiedTenantId: string | null;
  /** Every call the guard refused (a module bug: the run reports them and exits non-zero). */
  refusals: string[];
}

export function newGuardState(): GuardState {
  return { verifiedTenantId: null, refusals: [] };
}

/** True when the school profile read from the API is the Kijani Ridge demo school (and it is that school only). */
export function isDemoSchool(profile: { name?: unknown; slug?: unknown; tenantId?: unknown } | null | undefined): boolean {
  return !!profile && profile.slug === DEMO_SLUG && profile.name === DEMO_SCHOOL_NAME && typeof profile.tenantId === "string" && profile.tenantId.length > 0;
}

/** An e-mail may only be null/absent or a demo address. */
export function emailAllowed(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  return typeof v === "string" && v.toLowerCase().endsWith(`@${DEMO_EMAIL_DOMAIN}`);
}

/** A phone may only be null/absent or +254 000 NNN NNN (spaces optional). */
export function phoneAllowed(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  return typeof v === "string" && /^\+254\s?000\s?\d{3}\s?\d{3}$/.test(v);
}

function walkBody(body: unknown, path: string, problems: string[]): void {
  if (Array.isArray(body)) { body.forEach((x, i) => walkBody(x, `${path}[${i}]`, problems)); return; }
  if (!body || typeof body !== "object") return;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const here = path ? `${path}.${k}` : k;
    const key = k.toLowerCase();
    if (key === "channels") {
      if (!(Array.isArray(v) && v.length === 1 && v[0] === "in_app")) problems.push(`${here} must be exactly ["in_app"]`);
    } else if (key === "email" || key.endsWith("_email")) {
      if (!emailAllowed(v)) problems.push(`${here} must be null or end in @${DEMO_EMAIL_DOMAIN}`);
    } else if (key === "phone" || key.endsWith("_phone")) {
      if (!phoneAllowed(v)) problems.push(`${here} must be null or look like +254 000 NNN NNN`);
    }
    walkBody(v, here, problems);
  }
}

/**
 * Returns null when the call may go ahead, or the reason it is refused. `path` is the URL's path (no query string),
 * `body` the parsed JSON body (or undefined).
 */
export function checkCall(state: GuardState, method: string, path: string, body: unknown): string | null {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return null;
  if (m === "DELETE") return "the seeder never deletes anything";
  if (m !== "POST" && m !== "PATCH" && m !== "PUT") return `method ${m} is not allowed`;
  if (AUTH_WRITES.has(`${m} ${path}`)) return null;

  const mt = /^\/v1\/tenants\/([^/]+)(\/.*)?$/.exec(path);
  if (!mt) return `writes outside a school are not allowed (${m} ${path})`;
  if (!state.verifiedTenantId) return "the school has not been verified as the Kijani Ridge demo school yet";
  if (mt[1] !== state.verifiedTenantId) return "that is not the verified Kijani Ridge school";
  const rel = mt[2] ?? "/";
  for (const [re, why] of DENIED) if (re.test(rel)) return `${m} ${rel} is refused: ${why}`;

  const problems: string[] = [];
  walkBody(body, "", problems);
  if (/^\/communications\/announcements(\/|$)/.test(rel) && m === "POST" && !/\/publish$/.test(rel)) {
    const ch = (body as { channels?: unknown } | undefined)?.channels;
    if (ch === undefined) problems.push('channels must be given, as ["in_app"] (the API default also pushes)');
  }
  return problems.length ? `${m} ${rel} is refused: ${problems.join("; ")}` : null;
}

/** Wraps a fetch so every call passes checkCall first. A refusal throws (the call is never made). */
export function guardedFetch(state: GuardState, real: (url: string, init?: RequestInit) => Promise<Response>, writes?: Set<string>) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body) { try { body = JSON.parse(init.body); } catch { body = undefined; } }
    const refusal = checkCall(state, method, u.pathname, body);
    if (refusal) {
      const message = `guard: ${refusal}`;
      state.refusals.push(message);
      // A 403 the client turns into an ApiError that carries the reason (a thrown error would read as "can't reach the server").
      return new Response(JSON.stringify({ error: { code: "forbidden", message } }), { status: 403, headers: { "content-type": "application/json" } });
    }
    if (writes && method !== "GET" && method !== "HEAD") writes.add(`${method} ${u.pathname.replace(/\/v1\/tenants\/[^/]+/, "/v1/tenants/{id}").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "{id}")}`);
    return real(url, init);
  };
}
