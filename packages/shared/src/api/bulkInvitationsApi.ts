import {
  BULK_CHUNK_SIZE,
  tallyResults,
  type BulkMode,
  type BulkOutcome,
  type BulkReason,
  type BulkResult,
  type BulkTotals,
  type BulkKind,
  type InviteLink,
  type LearnerLogin,
  type SecretsOfChunk,
  type SignInCounts,
  type SignInFilter,
  type SignInAccess,
  type SignInPerson,
  signInAccess,
} from "../bulkInvitations";
import { apiClient } from "./client";
import type { components } from "./schema";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { permissionCodes } from "./sessionApi";

/**
 * Bulk invitations, bulk learner logins and "who has not signed in yet" on apps/api (apps/api/docs/BULK-INVITATIONS.md). The rules of
 * the page (chunking, waiting on a 429, merging, the words) are in `../bulkInvitations`; this file only makes the calls and reads
 * the answers.
 *
 * ONE request names at most BULK_CHUNK_SIZE people (25 staff, 25 guardians, 50 learners). Send one request at a time: the server's
 * rate limits count people, not requests.
 *
 * Secrets: the answer to a learner batch holds each new login's ONE-TIME password, and an invitation batch holds a link token for
 * each person the server could not e-mail (only when e-mail is off). `splitSecrets` takes them out of the results as the answer is
 * read; `BulkAnswer.results` never holds one, so merging, counting, listing and error reporting cannot leak one. The caller keeps
 * `secrets` in component memory only.
 */

type Schemas = components["schemas"];

// Compile-time guard: the words of this app's types are exactly the API's (a new outcome or reason in the OpenAPI file fails here).
type SameAs<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _outcomesMatch: SameAs<Schemas["BulkInvitationOutcome"], BulkOutcome> = true;
const _reasonsMatch: SameAs<Schemas["BulkInvitationReason"], BulkReason> = true;
void _outcomesMatch;
void _reasonsMatch;

export interface BulkAnswer {
  mode: BulkMode;
  results: BulkResult[];
  totals: BulkTotals;
  /** Shown once to the administrator who asked, kept in memory only. */
  secrets: SecretsOfChunk;
}

interface CallOptions {
  signal?: AbortSignal;
}

function uniqueIds(ids: readonly string[], kind: BulkKind): string[] {
  const unique = [...new Set(ids)];
  if (unique.length === 0) throw new Error("Name at least one person.");
  if (unique.length > BULK_CHUNK_SIZE[kind]) throw new Error(`At most ${BULK_CHUNK_SIZE[kind]} people can be sent in one go.`);
  return unique;
}

/** Turns the server's invitation answer into results with no secret, plus the links the server could not e-mail. */
export function splitInvitationAnswer(kind: "staff" | "guardians", res: Schemas["BulkInvitationsResponse"]): BulkAnswer {
  const results: BulkResult[] = [];
  const links: InviteLink[] = [];
  for (const r of res.results) {
    results.push({ personId: r.person_id, outcome: r.outcome, reason: r.reason ?? null, delivery: r.invitation?.delivery ?? null });
    // A token only comes back when e-mail is off; one the server did send is never returned.
    if (r.outcome === "created" && r.invitation?.token) links.push({ personId: r.person_id, kind, token: r.invitation.token, expiresAt: r.invitation.expires_at });
  }
  return { mode: res.mode, results, totals: tallyResults(results), secrets: { logins: [], links } };
}

/** Turns the server's learner-login answer into results with no password, plus the logins (login id and one-time password). */
export function splitLoginAnswer(res: Schemas["BulkStudentAccountsResponse"]): BulkAnswer {
  const results: BulkResult[] = [];
  const logins: LearnerLogin[] = [];
  for (const r of res.results) {
    results.push({ personId: r.person_id, outcome: r.outcome, reason: r.reason ?? null, delivery: null });
    if (r.outcome === "created" && r.login_id && r.one_time_password) logins.push({ personId: r.person_id, loginId: r.login_id, password: r.one_time_password });
  }
  return { mode: "invite", results, totals: tallyResults(results), secrets: { logins, links: [] } };
}

/** Invites up to 25 staff records by e-mail (`mode: "resend"`: a new link, the old one void). Needs `identity.accounts.manage`. */
export async function apiBulkInviteStaff(tenantId: string, staffIds: readonly string[], mode: BulkMode = "invite", opts: CallOptions = {}): Promise<BulkAnswer> {
  const ids = uniqueIds(staffIds, "staff");
  const res = await apiClient().post("/v1/tenants/{tenantId}/bulk-invitations/staff", { path: { tenantId }, tenantId, body: { staff_ids: ids, mode }, signal: opts.signal });
  return splitInvitationAnswer("staff", res);
}

export interface GuardianToInvite {
  guardianId: string;
  /** The relationship the invitation is for; the guardian's earliest active relationship when absent. */
  learnerId?: string | null;
}

/** Invites up to 25 guardians that have an e-mail address. Needs `identity.accounts.manage`. */
export async function apiBulkInviteGuardians(tenantId: string, guardians: readonly GuardianToInvite[], mode: BulkMode = "invite", opts: CallOptions = {}): Promise<BulkAnswer> {
  const seen = new Set<string>();
  const unique = guardians.filter((g) => (seen.has(g.guardianId) ? false : (seen.add(g.guardianId), true)));
  uniqueIds(unique.map((g) => g.guardianId), "guardians");
  const body = { guardians: unique.map((g) => ({ guardian_id: g.guardianId, ...(g.learnerId ? { learner_id: g.learnerId } : {}) })), mode };
  const res = await apiClient().post("/v1/tenants/{tenantId}/bulk-invitations/guardians", { path: { tenantId }, tenantId, body, signal: opts.signal });
  return splitInvitationAnswer("guardians", res);
}

/** Makes up to 50 learner logins. Each new login's one-time password is in `secrets.logins` and nowhere else. Needs `resource.learner.write`. */
export async function apiBulkCreateStudentAccounts(tenantId: string, learnerIds: readonly string[], opts: CallOptions = {}): Promise<BulkAnswer> {
  const ids = uniqueIds(learnerIds, "learners");
  const res = await apiClient().post("/v1/tenants/{tenantId}/bulk-student-accounts", { path: { tenantId }, tenantId, body: { learner_ids: ids }, signal: opts.signal });
  return splitLoginAnswer(res);
}

// ---------------------------------------------------------------- who has not signed in yet

export interface SignInStatusPage {
  counts: SignInCounts;
  people: SignInPerson[];
  nextCursor: string | null;
}

export function signInPersonFromApi(p: Schemas["SignInPerson"]): SignInPerson {
  return {
    id: p.id, learnerId: p.learner_id, name: p.full_name, role: p.role, hasEmail: p.has_email, state: p.state,
    invitedAt: p.invited_at, expiresAt: p.expires_at, delivery: p.delivery, lastSignInAt: p.last_sign_in_at,
  };
}

function countsFromApi(c: Schemas["SignInCounts"]): SignInCounts {
  return { total: c.total, notInvited: c.not_invited, invited: c.invited, expired: c.expired, accepted: c.accepted, signedIn: c.signed_in };
}

/** One page of the status read: the counts for the WHOLE school (whatever the filter or page) and the people on this page. */
export async function apiSignInStatus(
  tenantId: string,
  kind: BulkKind,
  opts: { state?: SignInFilter; limit?: number; cursor?: string; signal?: AbortSignal } = {},
): Promise<SignInStatusPage> {
  const options = { path: { tenantId }, tenantId, query: { limit: opts.limit ?? API_PAGE_LIMIT, ...(opts.state ? { state: opts.state } : {}), ...(opts.cursor ? { cursor: opts.cursor } : {}) }, signal: opts.signal };
  const res =
    kind === "staff" ? await apiClient().get("/v1/tenants/{tenantId}/sign-in-status/staff", options)
    : kind === "guardians" ? await apiClient().get("/v1/tenants/{tenantId}/sign-in-status/guardians", options)
    : await apiClient().get("/v1/tenants/{tenantId}/sign-in-status/learners", options);
  return { counts: countsFromApi(res.counts), people: res.items.map(signInPersonFromApi), nextCursor: res.page.next_cursor };
}

/** Every page of the status read (200 a page), with the counts of the first. Names come with the people: the read carries the directory name. */
export async function apiSignInStatusAll(tenantId: string, kind: BulkKind, state?: SignInFilter, signal?: AbortSignal): Promise<{ counts: SignInCounts; people: SignInPerson[] }> {
  let counts: SignInCounts | null = null;
  const people = await listAllPages(async (cursor) => {
    const page = await apiSignInStatus(tenantId, kind, { state, cursor, signal });
    counts ??= page.counts;
    return { items: page.people, page: { next_cursor: page.nextCursor } };
  });
  return { counts: counts ?? { total: 0, notInvited: 0, invited: 0, expired: 0, accepted: 0, signedIn: 0 }, people };
}

/**
 * What the page shows this person: read from their own permission list (`GET /v1/rbac/permissions`). A list that cannot be read counts as
 * no access, so a tab is hidden rather than offered and refused. Only what is shown: the API decides every call.
 */
export async function apiSignInAccess(tenantId: string): Promise<SignInAccess> {
  try {
    return signInAccess(await permissionCodes(tenantId));
  } catch {
    return signInAccess([]);
  }
}

/** Bulk reset passwords for up to 50 learners (one-time passwords split into secrets, shown once, never cached). */
export async function apiBulkResetStudentPasswords(
  tenantId: string,
  learnerIds: readonly string[],
  opts: CallOptions = {},
): Promise<BulkAnswer> {
  const ids = uniqueIds(learnerIds, "learners");
  const res = await apiClient().post("/v1/tenants/{tenantId}/bulk-student-accounts/reset-passwords", {
    path: { tenantId },
    tenantId,
    body: { learner_ids: ids },
    signal: opts.signal,
  });
  const results: BulkResult[] = [];
  const logins: LearnerLogin[] = [];
  const rows = (res.results ?? []) as unknown as Array<{
    person_id: string;
    outcome: "reset" | "not_found" | "refused";
    reason?: string;
    login_id?: string;
    one_time_password?: string;
  }>;
  for (const r of rows) {
    const outcome: BulkOutcome = r.outcome === "reset" ? "created" : r.outcome;
    results.push({ personId: r.person_id, outcome, reason: (r.reason as BulkReason | undefined) ?? null, delivery: null });
    if (r.outcome === "reset" && r.login_id && r.one_time_password) {
      logins.push({ personId: r.person_id, loginId: r.login_id, password: r.one_time_password });
    }
  }
  return { mode: "resend", results, totals: tallyResults(results), secrets: { logins, links: [] } };
}

/** Bulk generate shareable invitation links/codes for phone-only guardians (up to 25 per batch; tokens split into secrets). */
export async function apiBulkInvitePhoneGuardians(
  tenantId: string,
  guardians: readonly GuardianToInvite[],
  opts: CallOptions = {},
): Promise<BulkAnswer> {
  const seen = new Set<string>();
  const list: { guardian_id: string; learner_id?: string }[] = [];
  for (const g of guardians) {
    if (seen.has(g.guardianId)) continue;
    seen.add(g.guardianId);
    list.push(g.learnerId ? { guardian_id: g.guardianId, learner_id: g.learnerId } : { guardian_id: g.guardianId });
  }
  if (list.length === 0) throw new Error("Name at least one guardian.");
  if (list.length > BULK_CHUNK_SIZE.guardians) throw new Error(`At most ${BULK_CHUNK_SIZE.guardians} guardians can be sent in one go.`);
  const res = await apiClient().post("/v1/tenants/{tenantId}/bulk-invitations/guardians-phone", {
    path: { tenantId },
    tenantId,
    body: { guardians: list },
    signal: opts.signal,
  });
  const results: BulkResult[] = [];
  const links: InviteLink[] = [];
  const rows = (res.results ?? []) as unknown as Array<{
    person_id: string;
    outcome: "created" | "refused" | "not_found";
    reason?: string;
    invitation?: { expires_at: string; delivery?: "sms_sent" | "manual_sms_code"; phone_hint?: string | null; token?: string };
  }>;
  for (const r of rows) {
    // A guardian whose link was texted gets no token back; everyone else keeps the one-time link, exactly as before.
    const texted = r.outcome === "created" && r.invitation?.delivery === "sms_sent";
    results.push({
      personId: r.person_id,
      outcome: r.outcome,
      reason: (r.reason as BulkReason | undefined) ?? null,
      delivery: r.outcome === "created" ? (texted ? "texted" : "text_not_sent") : null,
      ...(texted && r.invitation?.phone_hint ? { phoneHint: r.invitation.phone_hint } : {}),
    });
    if (r.outcome === "created" && r.invitation?.token) {
      links.push({ personId: r.person_id, kind: "guardians", token: r.invitation.token, expiresAt: r.invitation.expires_at });
    }
  }
  return { mode: "invite", results, totals: tallyResults(results), secrets: { logins: [], links } };
}
