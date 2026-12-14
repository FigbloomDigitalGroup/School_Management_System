/**
 * Client error reporting, one place for both apps (docs/GOOGLE-KEYS-AND-ERROR-REPORTING.md, section 2).
 *
 * Where the reports go is NOT decided (FIG-1886: hosted Sentry in the EU, or our own endpoint on the API). This file is the
 * part that is the same either way: what may leave the device, and when nothing may. The vendor is a `transport` that a later
 * change plugs in; until then, and in every build without a DSN, `reportError` does nothing at all.
 *
 * The rules (so no one has to guess later):
 * - Off unless the build has a DSN AND a transport is registered. A build without either sends nothing and behaves as before.
 * - Sent: error name and message, stack, route (ids and slugs removed), the API request id, the role kind, the app, the release.
 * - Never sent: e-mail, name, learner or school names, request or response bodies, form values, URLs with ids or query strings.
 *   An API error is reduced to its code, status and request id: the server's message text can carry names.
 * - No session replay, no breadcrumbs, no user object. The shape below is the whole payload, so a test can prove it.
 */

import { isApiError } from "./api/errors";

export type ErrorReportSource = "react" | "window" | "promise" | "native" | "manual";
export type ErrorReportApp = "web" | "phone";

/** The whole payload. Anything not listed here cannot be sent. */
export interface ErrorReport {
  app: ErrorReportApp;
  source: ErrorReportSource;
  /** The error's class name ("TypeError", "ApiError"); "Error" if it is not a plain identifier. */
  name: string;
  /** Scrubbed, at most MAX_MESSAGE characters. For an API error: its code and HTTP status only. */
  message: string;
  /** Scrubbed, at most MAX_STACK characters. */
  stack?: string;
  /** React component names only, at most MAX_STACK characters. */
  componentStack?: string;
  /** The build (a git SHA or a version), when the build says it. */
  release?: string;
  /** The screen's path with school and organisation slugs and ids replaced, e.g. "/s/:school/admin/fees". */
  route?: string;
  /** The API's correlation id (X-Request-Id), so a report can be matched to the server's log line. */
  requestId?: string;
  /** The kind of signed-in user: "teacher", "parent" and so on. Never a name or an id. */
  role?: string;
  apiStatus?: number;
  apiCode?: string;
}

/** What a vendor adapter implements. Called at most `maxPerMinute` times a minute, never with an error it throws escaping. */
export type ErrorReportTransport = (report: ErrorReport) => void | Promise<unknown>;

export interface ErrorReportingConfig {
  /** The build-time address of the collector (`VITE_ERROR_REPORTING_DSN`, the phone's `ERROR_REPORTING_DSN`). Blank or missing = off. */
  dsn?: string | undefined;
  app: ErrorReportApp;
  release?: string | undefined;
  /** The vendor adapter. Without one nothing is sent, even with a DSN. */
  transport?: ErrorReportTransport | undefined;
  /** The current screen's path, read when an error is reported. */
  getRoute?: () => string | undefined;
  /** The signed-in user's role kind, read when an error is reported. */
  getRole?: () => string | undefined;
  /** At most this many reports a minute (default 10): a render loop must not flood the collector. */
  maxPerMinute?: number;
  /** The clock, for tests. */
  now?: () => number;
}

export const MAX_MESSAGE = 300;
export const MAX_STACK = 4000;
const DEFAULT_MAX_PER_MINUTE = 10;
const DEDUPE_WINDOW_MS = 60_000;

interface Active {
  app: ErrorReportApp;
  release?: string;
  transport: ErrorReportTransport;
  getRoute?: () => string | undefined;
  getRole?: () => string | undefined;
  maxPerMinute: number;
  now: () => number;
}

let active: Active | null = null;
let recent: Array<{ key: string; at: number }> = [];
let sentAt: number[] = [];

/**
 * Turns reporting on or off from the build's settings. Returns whether it is on. On only when there is a non-blank DSN and a
 * transport; calling it again replaces the earlier settings (and clears the counters).
 */
export function configureErrorReporting(config: ErrorReportingConfig): boolean {
  recent = [];
  sentAt = [];
  const dsn = config.dsn?.trim();
  if (!dsn || !config.transport) {
    active = null;
    return false;
  }
  active = {
    app: config.app,
    release: config.release?.trim() || undefined,
    transport: config.transport,
    getRoute: config.getRoute,
    getRole: config.getRole,
    maxPerMinute: config.maxPerMinute ?? DEFAULT_MAX_PER_MINUTE,
    now: config.now ?? Date.now,
  };
  return true;
}

export function isErrorReportingOn(): boolean {
  return active !== null;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// local part, "@", then a real host name (no "/" or ":"), so "render@https://host/a.js" (a Safari/Firefox stack frame) is not an e-mail.
const EMAIL = /[^\s@<>()"'`,;:/]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// "https://host/path?x=1#y" -> "https://host/path"; also a bare "bundle.js?platform=android:1:2" -> "bundle.js:1:2".
const URL_QUERY = /([^\s?#()'"]+)[?#][^\s:()'"]*/g;
// Admission, staff and parent numbers: ST-0001, TC-0001, PT-0001, ADM-12345.
const PERSON_NUMBER = /\b[A-Z]{2,4}-\d{3,}\b/g;
// Phone numbers and other long numbers, with single spaces or dashes inside: 0712 345 678, +254712345678, 2026-12-14.
const LONG_NUMBER = /\+?\d(?:[\s-]?\d){6,}/g;

function scrubIds(s: string): string {
  return s.replace(EMAIL, "<email>").replace(UUID, "<id>").replace(URL_QUERY, "$1");
}

/** For free text (an error message): also removes person numbers and long numbers. */
export function scrubText(s: string): string {
  return scrubIds(s).replace(PERSON_NUMBER, "<id>").replace(LONG_NUMBER, "<num>");
}

/** A stack: its message lines get the full scrub, its frame lines only the id/e-mail/query scrub, so line and column numbers stay readable. */
export function scrubStack(stack: string): string {
  const FRAME = /^\s*(at\s|[^\s]*@\S+:\d+:\d+\s*$)/;
  let inFrames = false;
  return stack
    .split("\n")
    .map((line) => {
      if (!inFrames && FRAME.test(line)) inFrames = true;
      return inFrames ? scrubIds(line) : scrubText(line);
    })
    .join("\n");
}

const SAFE_SEGMENT = /^[a-z][a-z-]{0,40}$/;

/**
 * A screen path with everything that could name someone removed: "/s/kijani-ridge/admin/learners/3f2a..." becomes
 * "/s/:school/admin/learners/:x". Keeps only lowercase words (the screens' own names); the query string and fragment go.
 */
export function scrubRoute(path: string | undefined | null): string | undefined {
  if (!path) return undefined;
  const clean = path.split(/[?#]/)[0] ?? "";
  const parts = clean.split("/").filter((p) => p.length > 0);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    const before = out[out.length - 1];
    if (before === "s") out.push(":school");
    else if (before === "org") out.push(":org");
    else out.push(SAFE_SEGMENT.test(seg) ? seg : ":x");
  }
  return "/" + out.slice(0, 12).join("/");
}

const NAME = /^[A-Za-z_$][A-Za-z0-9_$.]{0,59}$/;
const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;
const ROLE = /^[a-z][a-z_-]{0,23}$/;

function requestIdFrom(error: unknown): string | undefined {
  const id = isApiError(error)
    ? error.requestId
    : error && typeof error === "object" && "requestId" in error
      ? (error as { requestId?: unknown }).requestId
      : undefined;
  return typeof id === "string" && REQUEST_ID.test(id) ? id : undefined;
}

/**
 * Not bugs: the request never got an answer (offline, timed out) or the screen left before it finished. On a phone network
 * these are routine, and reporting them would bury the real errors. Every other API answer, a 403 or a 500 included, is reported
 * when it escapes unhandled, because a screen that does not catch one is a bug.
 */
export function isExpectedNoise(error: unknown): boolean {
  return isApiError(error) && (error.code === "network_error" || error.code === "timeout" || error.code === "aborted");
}

export interface ReportContext {
  source?: ErrorReportSource;
  /** Overrides the request id read from the error. */
  requestId?: string;
  /** React's component stack, from an error boundary. */
  componentStack?: string;
  /** Overrides the current route. */
  route?: string;
}

/** Builds the payload from any thrown value, applying every rule above. Exported for tests; `reportError` calls it. */
export function buildReport(error: unknown, ctx: ReportContext, base: { app: ErrorReportApp; release?: string; route?: string; role?: string }): ErrorReport {
  const report: ErrorReport = { app: base.app, source: ctx.source ?? "manual", name: "Error", message: "" };
  if (isApiError(error)) {
    report.name = "ApiError";
    report.message = `${error.code} (HTTP ${error.status})`;
    report.apiStatus = error.status;
    report.apiCode = error.code;
  } else if (error instanceof Error) {
    report.name = NAME.test(error.name) ? error.name : "Error";
    report.message = scrubText(error.message).slice(0, MAX_MESSAGE);
  } else if (typeof error === "string") {
    report.name = "NonError";
    report.message = scrubText(error).slice(0, MAX_MESSAGE);
  } else {
    // An object or number thrown: never stringify it, it could hold anything.
    report.name = "NonError";
    report.message = `a ${error === null ? "null" : typeof error} value was thrown`;
  }
  if (error instanceof Error && error.stack && !isApiError(error)) report.stack = scrubStack(error.stack).slice(0, MAX_STACK);
  if (ctx.componentStack) report.componentStack = scrubIds(ctx.componentStack).slice(0, MAX_STACK);
  if (base.release) report.release = base.release;
  const route = scrubRoute(ctx.route ?? base.route);
  if (route) report.route = route;
  const requestId = ctx.requestId && REQUEST_ID.test(ctx.requestId) ? ctx.requestId : requestIdFrom(error);
  if (requestId) report.requestId = requestId;
  if (base.role && ROLE.test(base.role)) report.role = base.role;
  return report;
}

/**
 * Reports an error if reporting is on; does nothing otherwise. Never throws, never blocks the caller: a failure in the
 * reporter must not become a second error. Repeats of the same error within a minute are dropped, and so is everything past
 * `maxPerMinute`. Returns whether a report went to the transport.
 */
export function reportError(error: unknown, ctx: ReportContext = {}): boolean {
  const cfg = active;
  if (!cfg) return false;
  try {
    if (isExpectedNoise(error)) return false;
    const now = cfg.now();
    const report = buildReport(error, ctx, {
      app: cfg.app,
      release: cfg.release,
      route: safely(cfg.getRoute),
      role: safely(cfg.getRole),
    });
    const key = `${report.name}|${report.message}|${(report.stack ?? "").split("\n").slice(0, 3).join("|")}`;
    recent = recent.filter((r) => now - r.at < DEDUPE_WINDOW_MS);
    if (recent.some((r) => r.key === key)) return false;
    sentAt = sentAt.filter((t) => now - t < 60_000);
    if (sentAt.length >= cfg.maxPerMinute) return false;
    recent.push({ key, at: now });
    sentAt.push(now);
    const result = cfg.transport(report);
    if (result && typeof (result as Promise<unknown>).catch === "function") (result as Promise<unknown>).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

function safely(read: (() => string | undefined) | undefined): string | undefined {
  try {
    return read?.();
  } catch {
    return undefined;
  }
}
