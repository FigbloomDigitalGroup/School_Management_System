import { isApiError } from "./api/errors";
import { chunk } from "./api/pool";

/**
 * The rules of the "Sign-in invitations" page (docs/web-on-api/sign-in-invitations.md, apps/api/docs/BULK-INVITATIONS.md): no
 * network and no DOM, so the phone can compile it and every rule is a plain test.
 *
 * At the cutover every person is invited again. The API takes a few people at a time (25 staff, 25 guardians, 50 learner logins)
 * and counts PEOPLE against its rate limits, so the page sends ONE chunk at a time, waits when the server says to, and sends the
 * SAME chunk again (safe: a person who already went through answers `already_*`).
 *
 * Secrets: a learner's one-time password and an invitation link that the server could not e-mail are returned ONCE. They are split
 * from the rest of a result the moment the answer arrives (`splitSecrets` in api/bulkInvitationsApi.ts) so that nothing that is
 * merged, counted, listed or kept after the chunk can hold one. The page keeps them in component memory only.
 */

export type BulkKind = "staff" | "guardians" | "learners";
export type BulkMode = "invite" | "resend";
export type BulkOutcome = "created" | "already_invited" | "already_has_account" | "not_invited" | "refused" | "not_found";
export type BulkReason = "administrator_role" | "no_email" | "no_relationship" | "archived" | "invalid" | "logins_exhausted";
/**
 * How an invitation reached the person. `sent`, `failed` and `not_configured` are e-mail. For a phone-only guardian: `texted` (the link was
 * sent by SMS, no code is shown) or `text_not_sent` (SMS is off, the school is out of texts, or the number is not a Kenyan mobile: the
 * one-time link is shown once instead).
 */
export type BulkDelivery = "sent" | "failed" | "not_configured" | "texted" | "text_not_sent";
export type SignInState = "not_invited" | "invited" | "expired" | "accepted";
/** What the status read can be asked for: one state, or `not_signed_in` (everyone who has not signed in yet: the list to chase). */
export type SignInFilter = SignInState | "not_signed_in";

/** How many people one request may name, per kind (the API refuses more). */
export const BULK_CHUNK_SIZE: Record<BulkKind, number> = { staff: 25, guardians: 25, learners: 50 };
/** How many times the same chunk is sent again after a 429 before the run stops. */
export const BULK_MAX_RATE_RETRIES = 6;
/** Used when a 429 carries no Retry-After. */
export const BULK_DEFAULT_WAIT_SECONDS = 10;
/** The longest single wait: a bigger Retry-After is still waited for, in several tries, rather than blocking the page for minutes. */
export const BULK_MAX_WAIT_SECONDS = 120;
/** "Send again" also covers an invitation that has been open this long without being accepted. */
export const RESEND_AFTER_MS = 24 * 60 * 60 * 1000;

/** The people of one request, in order, at most the cap for `kind`. One chunk is one request; never send two at once. */
export function bulkChunks<T>(kind: BulkKind, items: readonly T[]): T[][] {
  return chunk(items, BULK_CHUNK_SIZE[kind]);
}

// ---------------------------------------------------------------- the people the status read lists

export interface SignInPerson {
  /** The staff record, guardian record or learner id: the id the bulk routes take. */
  id: string;
  /** Guardians only: the relationship an invitation would use. */
  learnerId: string | null;
  name: string;
  /** Staff only: the record's classification. */
  role: string | null;
  /** Staff and guardians: false means no invitation can be sent until the school records an address. Null for learners. */
  hasEmail: boolean | null;
  state: SignInState;
  invitedAt: string | null;
  expiresAt: string | null;
  /** Guardians with an open or expired invitation only. */
  delivery: "not_configured" | "pending" | "sent" | "failed" | null;
  lastSignInAt: string | null;
}

export interface SignInCounts {
  total: number;
  notInvited: number;
  invited: number;
  expired: number;
  accepted: number;
  /** Accepted and has signed in at least once. */
  signedIn: number;
}

/** Case-blind "contains" on the name; an empty query keeps everyone. Spaces in the query and the name are treated as one. */
export function filterByName<T extends { name: string }>(people: readonly T[], query: string): T[] {
  const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const q = squash(query);
  return q ? people.filter((p) => squash(p.name).includes(q)) : [...people];
}

export interface InviteTargets {
  /** Who "Invite everyone not invited" sends to. */
  send: SignInPerson[];
  /** Staff or guardians the API would refuse: no address. They need the office to add one first. */
  noEmail: SignInPerson[];
  /** Staff records that are school administrators: the platform invites those. */
  administrators: SignInPerson[];
}

/** The people "Invite everyone not invited" is for: never invited, with an address, and not a school administrator. */
export function inviteTargets(kind: BulkKind, people: readonly SignInPerson[]): InviteTargets {
  const out: InviteTargets = { send: [], noEmail: [], administrators: [] };
  for (const p of people) {
    if (p.state !== "not_invited") continue;
    if (kind === "staff" && p.role === "school_admin") out.administrators.push(p);
    else if (kind !== "learners" && p.hasEmail === false) out.noEmail.push(p);
    else out.send.push(p);
  }
  return out;
}

/**
 * Who "Send again" is for: an invitation that ran out, and one still open that was sent more than a day ago (the person has had
 * their chance to open it). Learners have no invitation to send again: a lost slip is a password reset, one learner at a time.
 */
export function resendTargets(kind: BulkKind, people: readonly SignInPerson[], now: number): SignInPerson[] {
  if (kind === "learners") return [];
  return people.filter((p) => {
    if (p.hasEmail === false) return false;
    if (kind === "staff" && p.role === "school_admin") return false;
    if (p.state === "expired") return true;
    if (p.state !== "invited" || !p.invitedAt) return false;
    const at = Date.parse(p.invitedAt);
    return Number.isFinite(at) && now - at >= RESEND_AFTER_MS;
  });
}

// ---------------------------------------------------------------- who may use the page

export interface SignInAccess {
  /** The page at all: a person without `identity.accounts.manage` sees nothing of it. */
  page: boolean;
  staff: boolean;
  guardians: boolean;
  learners: boolean;
}

/**
 * What the page shows a person, from their own permission list (`GET /v1/rbac/permissions`). Only what is SHOWN: the API refuses what
 * the person may not do, whatever this says. Staff and guardian invitations need `identity.accounts.manage` and the directory read of that
 * kind (the status read names people); learner logins need `resource.learner.write` and `resource.learner.read`. The page itself needs
 * `identity.accounts.manage`. An unreadable list is passed as an empty one: no access.
 */
export function signInAccess(codes: readonly string[]): SignInAccess {
  const has = (c: string) => codes.includes(c);
  const page = has("identity.accounts.manage");
  return {
    page,
    staff: page && has("resource.staff.read"),
    guardians: page && has("resource.guardian.read"),
    learners: page && has("resource.learner.write") && has("resource.learner.read"),
  };
}

// ---------------------------------------------------------------- what one chunk answered

/** One person's answer, with no secret in it. */
export interface BulkResult {
  personId: string;
  outcome: BulkOutcome;
  reason: BulkReason | null;
  /** Staff and guardians, for `created` only. */
  delivery: BulkDelivery | null;
  /** A guardian whose link was texted: the number with all but the last three digits hidden ("***123"). Absent otherwise. */
  phoneHint?: string;
}

export interface BulkTotals {
  requested: number;
  created: number;
  alreadyInvited: number;
  alreadyHasAccount: number;
  notInvited: number;
  refused: number;
  notFound: number;
  /** E-mails the provider accepted / did not accept. */
  sent: number;
  failed: number;
}

export function emptyTotals(): BulkTotals {
  return { requested: 0, created: 0, alreadyInvited: 0, alreadyHasAccount: 0, notInvited: 0, refused: 0, notFound: 0, sent: 0, failed: 0 };
}

/** The totals of a list of results (the list is the truth: the same person is counted once, as `mergeResults` keeps them). */
export function tallyResults(results: readonly BulkResult[]): BulkTotals {
  const t = emptyTotals();
  t.requested = results.length;
  for (const r of results) {
    if (r.outcome === "created") t.created += 1;
    else if (r.outcome === "already_invited") t.alreadyInvited += 1;
    else if (r.outcome === "already_has_account") t.alreadyHasAccount += 1;
    else if (r.outcome === "not_invited") t.notInvited += 1;
    else if (r.outcome === "refused") t.refused += 1;
    else t.notFound += 1;
    if (r.delivery === "sent") t.sent += 1;
    if (r.delivery === "failed") t.failed += 1;
  }
  return t;
}

/**
 * The results so far plus those of the chunk that just answered, in the order people were first answered. A person named again (a
 * chunk sent again after a lost answer, or a second run in the same visit) keeps their place and takes the newer answer.
 */
export function mergeResults(so_far: readonly BulkResult[], next: readonly BulkResult[]): BulkResult[] {
  const out = [...so_far];
  const at = new Map(out.map((r, i) => [r.personId, i] as const));
  for (const r of next) {
    const i = at.get(r.personId);
    if (i === undefined) { at.set(r.personId, out.length); out.push(r); } else out[i] = r;
  }
  return out;
}

export interface OutcomeGroup {
  /** "created", or "refused:no_email". */
  key: string;
  outcome: BulkOutcome;
  reason: BulkReason | null;
  label: string;
  /** What it means, in words. */
  detail: string;
  personIds: string[];
}

const OUTCOME_ORDER: BulkOutcome[] = ["created", "already_invited", "already_has_account", "not_invited", "refused", "not_found"];

/** The results grouped by outcome (and by reason for a refusal), in a fixed order: made, already done, nothing to do, refused, not found. */
export function groupResults(kind: BulkKind, results: readonly BulkResult[]): OutcomeGroup[] {
  const groups = new Map<string, OutcomeGroup>();
  for (const r of results) {
    const reason = r.outcome === "refused" ? r.reason : null;
    const key = reason ? `${r.outcome}:${reason}` : r.outcome;
    let g = groups.get(key);
    if (!g) {
      g = { key, outcome: r.outcome, reason, label: outcomeLabel(kind, r.outcome, reason), detail: outcomeDetail(kind, r.outcome, reason), personIds: [] };
      groups.set(key, g);
    }
    g.personIds.push(r.personId);
  }
  return [...groups.values()].sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------- waiting on a 429 and running the chunks

/** Raised inside a run when the person pressed Stop while it was waiting. */
export class BulkStoppedError extends Error {
  constructor() {
    super("Stopped.");
    this.name = "BulkStoppedError";
  }
}

export function isRateLimited(err: unknown): boolean {
  return isApiError(err) && (err.code === "rate_limited" || err.status === 429);
}

/** How long to wait after a 429: what the server asked for, at least a second, at most BULK_MAX_WAIT_SECONDS; 10 s when it said nothing. */
export function waitSeconds(retryAfter: number | null | undefined): number {
  if (retryAfter === null || retryAfter === undefined || !Number.isFinite(retryAfter) || retryAfter <= 0) return BULK_DEFAULT_WAIT_SECONDS;
  return Math.min(BULK_MAX_WAIT_SECONDS, Math.max(1, Math.ceil(retryAfter)));
}

export interface WaitInfo {
  seconds: number;
  /** 1 for the first wait. */
  attempt: number;
  maxRetries: number;
}

export interface RetryOptions {
  /** Defaults to BULK_MAX_RATE_RETRIES. */
  maxRetries?: number;
  /** Waits `ms` (tests pass an instant one). */
  sleep: (ms: number) => Promise<void>;
  onWait?: (info: WaitInfo) => void;
  shouldStop?: () => boolean;
}

/**
 * Calls `send`, and on a 429 waits the server's Retry-After and calls it again: the SAME call, so the same chunk of people. At most
 * `maxRetries` times, then the 429 is thrown. Any other failure is thrown at once. Stopping during a wait throws BulkStoppedError.
 */
export async function sendWithRateLimitRetry<T>(send: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const max = opts.maxRetries ?? BULK_MAX_RATE_RETRIES;
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (err) {
      if (!isRateLimited(err) || attempt >= max) throw err;
      const seconds = waitSeconds(isApiError(err) ? err.retryAfterSeconds : null);
      opts.onWait?.({ seconds, attempt: attempt + 1, maxRetries: max });
      await opts.sleep(seconds * 1000);
      if (opts.shouldStop?.()) throw new BulkStoppedError();
    }
  }
}

export interface ChunkReport<I, R> {
  /** 1-based. */
  index: number;
  of: number;
  people: I[];
  answer: R;
}

export interface RunOptions<I, R> {
  items: readonly I[];
  kind: BulkKind;
  /** One request for one chunk. */
  send: (people: I[]) => Promise<R>;
  /**
   * Awaited AFTER a chunk answered and BEFORE the next one is sent. This is where a learner slip (or a link the server could not
   * e-mail) is put in front of the administrator: the next chunk waits until this resolves.
   */
  afterChunk: (report: ChunkReport<I, R>) => Promise<void> | void;
  sleep: (ms: number) => Promise<void>;
  onWait?: (info: WaitInfo) => void;
  shouldStop?: () => boolean;
  maxRetries?: number;
}

export interface RunEnd {
  status: "done" | "stopped" | "failed";
  /** Chunks that answered. */
  answered: number;
  of: number;
  /** People in chunks that were not sent or did not answer. */
  unsent: number;
  /** For `failed`: what went wrong. */
  error?: unknown;
}

/**
 * Sends the chunks ONE AT A TIME (the API's limits count people, so a pool of parallel requests only runs into them). Stops at the
 * first failure that is not a 429 (a 429 is waited out and the same chunk sent again), or when the person presses Stop (checked
 * before each chunk and while waiting). Never throws.
 */
export async function runChunks<I, R>(opts: RunOptions<I, R>): Promise<RunEnd> {
  const chunks = bulkChunks(opts.kind, opts.items);
  let answered = 0;
  for (let i = 0; i < chunks.length; i++) {
    const people = chunks[i]!;
    const unsent = () => chunks.slice(i).reduce((n, c) => n + c.length, 0);
    if (opts.shouldStop?.()) return { status: "stopped", answered, of: chunks.length, unsent: unsent() };
    let answer: R;
    try {
      answer = await sendWithRateLimitRetry(() => opts.send(people), { maxRetries: opts.maxRetries, sleep: opts.sleep, onWait: opts.onWait, shouldStop: opts.shouldStop });
    } catch (error) {
      if (error instanceof BulkStoppedError) return { status: "stopped", answered, of: chunks.length, unsent: unsent() };
      return { status: "failed", answered, of: chunks.length, unsent: unsent(), error };
    }
    answered += 1;
    await opts.afterChunk({ index: i + 1, of: chunks.length, people, answer });
  }
  return { status: "done", answered, of: chunks.length, unsent: 0 };
}

// ---------------------------------------------------------------- the words

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function stateLabel(state: SignInFilter): string {
  switch (state) {
    case "not_invited": return "Not invited";
    case "invited": return "Invited, waiting";
    case "expired": return "Invitation ran out";
    case "accepted": return "Signed up";
    case "not_signed_in": return "Not signed in yet";
  }
}

/** What each state means for this kind, for the line under the counts. */
export function stateHelp(kind: BulkKind, state: SignInState): string {
  if (kind === "learners") {
    if (state === "not_invited") return "No login yet.";
    if (state === "invited") return "Has a login but has never signed in.";
    if (state === "expired") return "Not used for learners.";
    return "Has signed in.";
  }
  if (state === "not_invited") return "No invitation sent.";
  if (state === "invited") return "Invitation sent, not accepted yet.";
  if (state === "expired") return "The invitation lasted 72 hours and was not accepted.";
  return "Has a sign-in.";
}

export function outcomeLabel(kind: BulkKind, outcome: BulkOutcome, reason: BulkReason | null = null): string {
  switch (outcome) {
    case "created": return kind === "learners" ? "Login made" : "Invitation made";
    case "already_invited": return "Already invited";
    case "already_has_account": return kind === "learners" ? "Already has a login" : "Already has a sign-in";
    case "not_invited": return "Nothing to send again";
    case "not_found": return "Not found";
    case "refused": return reason ? `Not done: ${reasonShort(reason)}` : "Not done";
  }
}

function reasonShort(reason: BulkReason): string {
  switch (reason) {
    case "administrator_role": return "school administrator";
    case "no_email": return "no e-mail address";
    case "no_relationship": return "not linked to a learner";
    case "archived": return "archived";
    case "invalid": return "not valid";
    case "logins_exhausted": return "no more logins";
  }
}

/** The full sentence for a refusal. */
export function reasonText(reason: BulkReason): string {
  switch (reason) {
    case "administrator_role": return "A school administrator. The platform invites administrators, so they cannot be invited here.";
    case "no_email": return "There is no e-mail address on the record. Add one on the People page, then invite them.";
    case "no_relationship": return "Not linked to a learner who is still at the school.";
    case "archived": return "The record is archived.";
    case "invalid": return "The record could not be used.";
    case "logins_exhausted": return "The school has used all 9,999 learner logins, so no more can be made.";
  }
}

export function outcomeDetail(kind: BulkKind, outcome: BulkOutcome, reason: BulkReason | null = null): string {
  switch (outcome) {
    case "created": return kind === "learners" ? "A new login was made. The password is on the slip." : "A new invitation was made.";
    case "already_invited": return "A live invitation exists, so nothing was sent. Use Send again if it did not arrive.";
    case "already_has_account": return kind === "learners" ? "Already has a login, so nothing was changed." : "Already has a sign-in, so nothing was sent.";
    case "not_invited": return "Never invited, or the invitation was cancelled, so there was nothing to send again.";
    case "not_found": return "Not an active person of this school. They may have been archived since this list was loaded.";
    case "refused": return reason ? reasonText(reason) : "Not done.";
  }
}

export function deliveryText(delivery: BulkDelivery): string {
  switch (delivery) {
    case "sent": return "E-mail sent";
    case "failed": return "E-mail not delivered. The invitation exists: use Send again.";
    case "not_configured": return "E-mail is off on this system, so nothing was sent. The link is shown once, below.";
    case "texted": return "The link was texted to their phone. They set a password there and are texted a login ID. Nothing is shown here to hand over.";
    case "text_not_sent": return "The text could not be sent (texts are off, the school has no texts left, or the number is not a Kenyan mobile). The link is shown once, below. It only works for someone who already has an account and is signed in.";
  }
}

/** One line for the end of a run: what was made, and what was not. Zero counts are left out. */
export function summaryLine(kind: BulkKind, t: BulkTotals, texted = 0): string {
  const parts: string[] = [];
  if (t.created > 0) {
    if (kind === "learners") parts.push(`${plural(t.created, "login", "logins")} made`);
    else {
      const left = t.created - t.sent - t.failed - texted;
      const how = [t.sent > 0 ? `${t.sent} e-mailed` : "", texted > 0 ? `${texted} texted` : "", t.failed > 0 ? `${t.failed} not delivered` : "", left > 0 ? `${left} not ${texted > 0 ? "sent" : "e-mailed"}` : ""].filter(Boolean);
      parts.push(`${plural(t.created, "invitation", "invitations")} made${how.length ? ` (${how.join(", ")})` : ""}`);
    }
  }
  if (t.alreadyInvited > 0) parts.push(`${t.alreadyInvited} already invited`);
  if (t.alreadyHasAccount > 0) parts.push(`${t.alreadyHasAccount} already ${kind === "learners" ? "had a login" : "had a sign-in"}`);
  if (t.notInvited > 0) parts.push(`${t.notInvited} with nothing to send again`);
  if (t.refused > 0) parts.push(`${t.refused} not done`);
  if (t.notFound > 0) parts.push(`${t.notFound} not found`);
  return parts.length ? `${parts.join(", ")}.` : "Nothing was done.";
}

export function guardianNoEmailNote(n: number): string {
  return `${plural(n, "guardian has", "guardians have")} no e-mail address, so they cannot be invited here. Add an address to their record on the People page first (open a learner, then the guardian).`;
}

export function administratorsNote(n: number): string {
  return `${plural(n, "staff record is", "staff records are")} a school administrator. The platform invites administrators, so they are not in "Invite everyone not invited".`;
}

export function learnerResendNote(): string {
  return "A learner who has a login but has not signed in yet cannot be invited again here. If the slip was lost, reset that learner's password from their card on the People page.";
}

export function rateWaitText(info: WaitInfo): string {
  return `The school has sent a lot in a short time, so the system asked us to wait. Waiting ${plural(info.seconds, "second", "seconds")}, then sending the same batch again (try ${info.attempt} of ${info.maxRetries}). Nobody is sent twice.`;
}

/**
 * What to tell the person when a run stopped on an error. `lostLogins` is true for a learner batch whose answer never arrived: the
 * logins may exist and their passwords are gone.
 */
export function runFailureText(kind: BulkKind, err: unknown, lostLogins: boolean): string {
  if (isRateLimited(err)) {
    return "The school has reached its sending limit for now. Wait a few minutes and press the button again. Nobody is sent twice, because people already done are skipped.";
  }
  if (isApiError(err) && err.code === "forbidden") {
    return kind === "learners"
      ? "You are not allowed to make learner logins. This is for the school office."
      : "You are not allowed to send invitations. This is for school administrators.";
  }
  const base = isApiError(err) && err.message && err.status !== 0 ? err.message : "The server did not answer.";
  const noAnswer = !isApiError(err) || err.status === 0 || err.status >= 500;
  if (kind === "learners" && lostLogins && noAnswer) {
    return `${base} The last batch may have made logins whose passwords could not be shown. Reload the list: any learner who now shows "Invited, waiting" and is not on a slip needs a password reset from their card on the People page.`;
  }
  return `${base} Nothing was lost: reload the list and press the button again. People already done are skipped.`;
}

export function progressText(answered: number, of: number): string {
  return `Batch ${Math.min(answered + 1, of)} of ${of}`;
}

// ---------------------------------------------------------------- what is shown once

export interface LearnerLogin {
  personId: string;
  loginId: string;
  /** The one-time password. Memory only. */
  password: string;
}

export interface InviteLink {
  personId: string;
  kind: "staff" | "guardians";
  /** The single-use token. Memory only. */
  token: string;
  expiresAt: string;
}

export interface SecretsOfChunk {
  logins: LearnerLogin[];
  links: InviteLink[];
}

export function holdsSecrets(s: SecretsOfChunk): boolean {
  return s.logins.length > 0 || s.links.length > 0;
}

export interface SlipRow {
  personId: string;
  name: string;
  loginId: string;
  password: string;
}

/** The slip rows with names, in name order (then login id). A person with no known name is "Unknown learner". */
export function slipRows(logins: readonly LearnerLogin[], names: ReadonlyMap<string, string>): SlipRow[] {
  return logins
    .map((l) => ({ personId: l.personId, name: names.get(l.personId) ?? "Unknown learner", loginId: l.loginId, password: l.password }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.loginId.localeCompare(b.loginId));
}
