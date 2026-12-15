/**
 * Shared pieces of the Kijani Ridge demo seeder: the context every module gets, small helpers, and the sign-in.
 * Modules (./modules/*.ts) only ever talk to the API through `ctx.client`, whose fetch is the checked one from ./guard.
 */
import { createHash } from "node:crypto";
import {
  createApiClient,
  createMemoryTokenStore,
  isApiError,
  listAllPages,
  parseMfaStatus,
  type ApiClient,
} from "../../../packages/shared/src/api/index";
import { computeTotpCode } from "../totp";
import { guardedFetch, isDemoSchool, newGuardState, type GuardState } from "./guard";

/** A row read from the API. Reads are loosely typed on purpose; WRITES go through the typed client, so tsc checks every body. */
export type Row = Record<string, any>;

export interface Ctx {
  client: ApiClient;
  tenantId: string;
  /** Spread into a call whose only path parameter is the school: `client.post("/v1/tenants/{tenantId}/guardians", { ...ctx.t, body })`. */
  t: { path: { tenantId: string }; tenantId: string };
  /** The academic year and term the demo data lives in: the current one that is not an "Opening Balances" pseudo-term. */
  year: Row;
  term: Row;
  /** Today in Nairobi, YYYY-MM-DD. Note the term may already be over: never date a register, mark or visit outside it. */
  today: string;
  /** Mon-Fri days of the term (no public holiday, no school day off), from its first day to the earlier of its last day and today. */
  schoolDays: string[];
  classes: Row[];
  subjects: Row[];
  staff: Row[];
  /** Active learners only. */
  learners: Row[];
  /** Active class placements, learner id -> class id. */
  classOf: Map<string, string>;
  /** Active teaching assignments (class_id, subject_id, staff_member_id). */
  assignments: Row[];
  learnersIn(classId: string): Row[];
  /** Reads every page of a list: `await ctx.list("/v1/tenants/{tenantId}/staff", "staff", { active: true })`. The path is the OpenAPI template; the school is filled in. */
  list(path: string, key: string, query?: Record<string, unknown>): Promise<Row[]>;
  /** Runs `fn` on every item, `size` at a time; returns how many succeeded. A failure is counted and the first one is logged, the rest go on. */
  pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>): Promise<number>;
  /** A stable pseudo-random number in [0, 1) for these parts: the same parts give the same number on every run (idempotent demos). */
  rnd(...parts: (string | number)[]): number;
  /** A stable pick from a list for these parts. */
  pick<T>(xs: readonly T[], ...parts: (string | number)[]): T;
  /** Runs one named step, logs OK/FAIL with the text it returns, and never throws. */
  step(name: string, fn: () => Promise<string | void>): Promise<boolean>;
  log(line: string): void;
  /** Re-reads the lists a module may have changed for the next one (staff, learners, placements, assignments, subjects, classes). */
  refresh(): Promise<void>;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Today in Nairobi (UTC+3), YYYY-MM-DD. SEED_TODAY pins it (tests, a rehearsal at another date). */
export function nairobiToday(): string {
  return process.env.SEED_TODAY ?? new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
}

export function addDays(d: string, n: number): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
/** 0 = Sunday. */
export const dow = (d: string): number => new Date(`${d}T00:00:00Z`).getUTCDay();

export function stableRandom(...parts: (string | number)[]): number {
  return createHash("sha1").update(parts.join("|")).digest().readUInt32BE(0) / 2 ** 32;
}

export function errText(e: unknown): string {
  if (isApiError(e)) return `${e.code} (${e.status}) ${e.message}${e.details?.length ? ` ${JSON.stringify(e.details).slice(0, 300)}` : ""}`;
  return e instanceof Error ? e.message : String(e);
}

/** A "+254 000 NNN NNN" phone for a stable key: shaped like a Kenyan mobile but unreachable (no Kenyan number starts with 0 after 254). */
export function demoPhone(...key: (string | number)[]): string {
  const n = Math.floor(stableRandom("phone", ...key) * 1_000_000);
  const s = String(n).padStart(6, "0");
  return `+254 000 ${s.slice(0, 3)} ${s.slice(3)}`;
}

export interface SignInOptions {
  apiUrl: string;
  email: string;
  password: string;
  /** The fixed demo step code (six digits), or the account's authenticator key. One of the two. */
  stepCode?: string;
  totpSecret?: string;
  guard: GuardState;
  writes: Set<string>;
}

export async function signIn(o: SignInOptions): Promise<{ client: ApiClient; tenantId: string }> {
  const client = createApiClient({
    baseUrl: o.apiUrl,
    store: createMemoryTokenStore(),
    fetch: guardedFetch(o.guard, (url, init) => fetch(url, init), o.writes),
  });
  // A sensitive action may ask for the password again: that is the head teacher's own password to the same API.
  client.setAuthHandlers({
    onReauthRequired: async () => {
      await client.post("/v1/auth/reauth", { body: { password: o.password }, tenantId: null, keepSessionOn401: true });
      return true;
    },
  });
  const login = await client.post("/v1/auth/login/email", { body: { email: o.email, password: o.password }, auth: false, tenantId: null });
  client.store.set({ token: login.token, expiresAt: login.expiresAt, userId: login.user.id });
  const status = parseMfaStatus(await client.get("/v1/auth/mfa/status", { tenantId: null }));
  if (status.next === "enroll") throw new Error("this account has not set up its two-step code; the seeder never enrols one");
  if (status.next === "challenge") {
    const code = o.stepCode ?? (o.totpSecret ? computeTotpCode(o.totpSecret, Date.now(), 0) : null);
    if (!code) throw new Error("the account asks for a two-step code: set DEMO_STEP_CODE (six digits) or DEMO_TOTP_SECRET");
    await client.post("/v1/auth/mfa/challenge", { body: { code }, tenantId: null, keepSessionOn401: true });
  }
  const tenantId = login.activeTenantId;
  if (!tenantId) throw new Error("the account has no active school");
  client.setActiveTenant(tenantId);
  return { client, tenantId };
}

export interface BuildOptions {
  client: ApiClient;
  tenantId: string;
  guard: GuardState;
  log: (line: string) => void;
}

/** Verifies the school is the demo school (the writes stay refused until it is), then reads everything modules need. */
export async function buildContext(o: BuildOptions): Promise<{ ctx: Ctx; failures: () => number }> {
  const { client, tenantId, guard, log } = o;
  const t = { path: { tenantId }, tenantId } as Ctx["t"];
  const get = client.get as unknown as (path: string, opts: object) => Promise<any>;
  const list = (path: string, key: string, query: Record<string, unknown> = {}): Promise<Row[]> =>
    listAllPages<Row>(async (cursor) => {
      const r = await get(path, { ...t, query: { ...query, limit: 200, cursor } });
      return { items: r[key] ?? [], page: r.page };
    });

  const profile = (await get("/v1/tenants/{tenantId}/school-profile", t)).schoolProfile;
  if (!isDemoSchool(profile) || profile.tenantId !== tenantId) {
    throw new Error(`refusing to run: the signed-in school is "${profile?.name}" (${profile?.slug}), not Kijani Ridge Academy (kijani-ridge)`);
  }
  guard.verifiedTenantId = tenantId;

  let failed = 0;
  const today = nairobiToday();
  const years = await list("/v1/tenants/{tenantId}/academic-years", "academic_years");
  const terms = await list("/v1/tenants/{tenantId}/academic-terms", "terms");
  const realYears = new Set(years.filter((y) => !/opening/i.test(String(y.label))).map((y) => y.id));
  const term = terms.find((x) => x.is_current && realYears.has(x.academic_year_id)) ?? [...terms].filter((x) => realYears.has(x.academic_year_id)).sort((a, b) => String(b.starts_on).localeCompare(String(a.starts_on)))[0];
  if (!term) throw new Error("the school has no real term (only an Opening Balances one)");
  const year = years.find((y) => y.id === term.academic_year_id)!;

  const hol = await get("/v1/tenants/{tenantId}/holidays", t);
  const off = new Set<string>((hol.public_holidays ?? []).map((h: Row) => String(h.holiday_date)));
  const offRanges: Array<[string, string]> = (hol.school_days_off ?? []).map((d: Row) => [String(d.starts_on ?? d.day ?? d.date), String(d.ends_on ?? d.day ?? d.date)]);
  const lastDay = term.ends_on < today ? term.ends_on : today;
  const schoolDays: string[] = [];
  for (let d = term.starts_on as string; d <= lastDay; d = addDays(d, 1)) {
    const w = dow(d);
    if (w === 0 || w === 6 || off.has(d) || offRanges.some(([a, b]) => d >= a && d <= b)) continue;
    schoolDays.push(d);
  }

  const ctx = {
    client, tenantId, t, year, term, today, schoolDays,
    classes: [] as Row[], subjects: [] as Row[], staff: [] as Row[], learners: [] as Row[], assignments: [] as Row[],
    classOf: new Map<string, string>(),
    learnersIn(classId: string) { return ctx.learners.filter((l) => ctx.classOf.get(l.id) === classId); },
    list,
    async pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>): Promise<number> {
      let i = 0, bad = 0, first: unknown = null;
      await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
        while (i < items.length) {
          const x = items[i++]!;
          try { await fn(x); } catch (e) { bad++; first ??= e; }
        }
      }));
      if (bad) { failed += bad; log(`   (${bad} of ${items.length} failed; first: ${errText(first)})`); }
      return items.length - bad;
    },
    rnd: stableRandom,
    pick<T>(xs: readonly T[], ...parts: (string | number)[]): T { return xs[Math.floor(stableRandom(...parts) * xs.length)]!; },
    async step(name: string, fn: () => Promise<string | void>): Promise<boolean> {
      try { const r = await fn(); log(`OK   ${name}${r ? `: ${r}` : ""}`); return true; }
      catch (e) { failed++; log(`FAIL ${name}: ${errText(e)}`); return false; }
    },
    log,
    async refresh() {
      ctx.classes = (await list("/v1/tenants/{tenantId}/classes", "classes", { academicYearId: year.id })).filter((c) => c.active && !c.archived_at);
      ctx.subjects = (await list("/v1/tenants/{tenantId}/subjects", "subjects")).filter((s) => s.active && !s.archived_at);
      ctx.staff = (await list("/v1/tenants/{tenantId}/staff", "staff")).filter((s) => s.active !== false && !s.archived_at);
      ctx.learners = (await list("/v1/tenants/{tenantId}/learners", "learners")).filter((l) => l.active && !l.archived_at);
      ctx.assignments = await list("/v1/tenants/{tenantId}/teaching-assignments", "assignments", { active: true });
      const placed = await list("/v1/tenants/{tenantId}/class-memberships", "memberships", { active: true });
      ctx.classOf = new Map(placed.map((m) => [m.learner_id as string, m.class_id as string]));
    },
  } as Ctx;
  await ctx.refresh();
  log(`school ${profile.name} (${profile.slug}); ${year.label}, ${term.label} ${term.starts_on}..${term.ends_on}; today ${today}; ${schoolDays.length} school days so far`);
  log(`  ${ctx.classes.length} classes, ${ctx.subjects.length} subjects, ${ctx.staff.length} staff, ${ctx.learners.length} learners (${ctx.classOf.size} placed), ${ctx.assignments.length} teaching assignments`);
  return { ctx, failures: () => failed };
}
