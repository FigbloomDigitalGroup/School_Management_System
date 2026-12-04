/**
 * Load runner for apps/api, against a LOCAL stack only (scripts/load/stack.mjs + scripts/load/seed.ts). Refuses any host that
 * is not 127.0.0.1 / localhost.
 *
 *   npx tsx scripts/load/run.ts <signin|register|parents|office|mixed> [flags]
 *
 *   --window <s>      seconds over which the sessions START (default 60). Real life is slower: a morning sign-in burst is 2 to 5
 *                     minutes, registers are taken over about 10 minutes. Shorter windows are a stress version of the same work.
 *   --sessions <n>    parents: page sessions (default 500); signin: sign-ins (default: every teacher and parent account); register: teachers (default 40)
 *   --rounds <n>      office: times each office user opens the three pages (default 3); --office <n> users (default all)
 *   --think <a-b>     seconds a person pauses between pages (parents 2-5, office 3-8, register 5-15)
 *   --date <YYYY-MM-DD>  register date (default: --date-index'th of the dates the seed left free, 0)
 *   --label <text>    a name for the result file, --out <path>, --users <path>, --api-url <url>
 *   mixed: runs parents, register, office and signin together in the one window (--parents --teachers --office --signins)
 *
 * Virtual people share one address and sign in once before the window (an 8 hour session), except in `signin`. Requests are
 * never retried: a 429 or a 5xx is counted as what it is. Also sampled during the run: the API process (CPU, memory), the
 * database container, database connections (pg_stat_activity) and a 5 per second probe of /readyz (a proxy for event-loop delay).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { computeTotpCode } from "../api-seed/totp";
import { Recorder, arrivalOffsets, errorRate, groupBy, parseRange, summarise, throughput } from "./stats";
import { assertLoopback } from "./util";

const argv = process.argv.slice(2);
const scenario = argv[0] ?? "";
const flag = (name: string, def?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const num = (name: string, def: number) => Number(flag(name, String(def)));
if (!["signin", "register", "parents", "office", "mixed"].includes(scenario)) {
  console.error("usage: npx tsx scripts/load/run.ts <signin|register|parents|office|mixed> [--window 60] [--sessions n] ...");
  process.exit(1);
}

const STATE_DIR = resolve(process.cwd(), "test-results/load");
const USERS = JSON.parse(readFileSync(resolve(process.cwd(), flag("users", "test-results/load/users.json")!), "utf8"));
const stack = existsSync(resolve(STATE_DIR, "stack.json")) ? JSON.parse(readFileSync(resolve(STATE_DIR, "stack.json"), "utf8")) : {};
const API = (flag("api-url") ?? USERS.apiUrl).replace(/\/+$/, "");
assertLoopback(API);
const TENANT: string = USERS.tenantId;
const WINDOW_S = num("window", 60);
const rec = new Recorder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const T0 = performance.now();
const now = () => performance.now() - T0;
const think = (range: [number, number]) => sleep(rnd(range[0], range[1]) * 1000);

// ---------------------------------------------------------------- HTTP

interface Account { email: string; password: string; role: "teacher" | "parent" | "admin"; totpSecret?: string; token?: string }
const label = (path: string) => path.replace(TENANT, ":t").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, ":id");

interface PageCtx { statuses: number[]; call: typeof call; paged: (acct: Account, path: string, query?: Record<string, string | undefined>) => Promise<any[]> }

async function call(acct: Account | null, method: "GET" | "POST", path: string, opts: { query?: Record<string, string | undefined>; body?: unknown; record?: boolean; ctx?: number[] } = {}): Promise<{ status: number; json: any }> {
  const qs = opts.query ? "?" + new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined) as [string, string][]).toString() : "";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (acct?.token) { headers.Authorization = `Bearer ${acct.token}`; if (path.includes(TENANT)) headers["X-Tenant-Id"] = TENANT; }
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const start = performance.now();
  let status = 0;
  let json: any = null;
  try {
    const res = await fetch(`${API}${path}${qs}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(60_000) });
    status = res.status;
    const text = await res.text();
    try { json = JSON.parse(text); } catch { json = null; }
  } catch { status = 0; }
  const ms = performance.now() - start;
  if (opts.record !== false) rec.request({ route: `${method} ${label(path)}`, status, ms, at: start - T0 });
  opts.ctx?.push(status);
  return { status, json };
}

async function page(name: string, fn: (c: PageCtx) => Promise<void>): Promise<void> {
  const statuses: number[] = [];
  const c: PageCtx = {
    statuses,
    call: ((acct: Account | null, method: "GET" | "POST", path: string, o: any = {}) => call(acct, method, path, { ...o, ctx: statuses })) as typeof call,
    paged: async (acct, path, query = {}) => {
      const out: any[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const r = await c.call(acct, "GET", path, { query: { ...query, limit: "200", cursor } });
        if (r.status !== 200 || !r.json) break;
        const key = Object.keys(r.json).find((k) => Array.isArray(r.json[k]));
        if (key) out.push(...r.json[key]);
        cursor = r.json.page?.next_cursor ?? undefined;
        if (!cursor) break;
      }
      return out;
    },
  };
  const start = performance.now();
  await fn(c).catch(() => statuses.push(0));
  const bad = statuses.find((s) => s === 0 || s >= 400);
  rec.page({ route: name, status: bad ?? 200, ms: performance.now() - start, at: start - T0 });
}

const t = (p: string) => `/v1/tenants/${TENANT}${p}`;

async function login(acct: Account, record: boolean, ctx?: number[]): Promise<boolean> {
  const r = await call(null, "POST", "/v1/auth/login/email", { body: { email: acct.email, password: acct.password }, record, ctx });
  if (r.status !== 200 || !r.json?.token) return false;
  acct.token = r.json.token;
  return true;
}

/** What the web app does after the password: who am I, and is a second step due (office users answer it with a code). */
async function signInPage(acct: Account, record: boolean): Promise<void> {
  const run = async (c: PageCtx | null) => {
    const ctx = c?.statuses;
    const ok = await login(acct, record, ctx);
    if (!ok) { ctx?.push(0); return; }
    const k = (m: "GET" | "POST", p: string, o: any = {}) => call(acct, m, p, { ...o, record, ctx });
    const [, st] = await Promise.all([k("GET", "/v1/auth/me"), k("GET", "/v1/auth/mfa/status")]);
    if (st.json?.next === "challenge" && acct.totpSecret) await k("POST", "/v1/auth/mfa/challenge", { body: { code: computeTotpCode(acct.totpSecret, Date.now(), 0) } });
    if (acct.role !== "parent") await k("GET", "/v1/rbac/permissions", { query: { limit: "200" } });
  };
  if (record) await page(`page: sign-in (${acct.role})`, run);
  else await run(null);
}

const teachers: Account[] = USERS.teachers.map((x: any) => ({ email: x.email, password: x.email.startsWith("teacher@alliance") ? "AllianceTeacher!2026" : USERS.password, role: "teacher" as const }));
const parents: Account[] = USERS.parents.map((x: any) => ({ email: x.email, password: USERS.password, role: "parent" as const }));
const admins: Account[] = USERS.admins.map((x: any) => ({ email: x.email, password: x.password, role: "admin" as const, totpSecret: x.totpSecret }));

async function preLogin(list: Account[]): Promise<number> {
  let i = 0, failed = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (i < list.length) { const a = list[i++]!; if (!a.token && !(await signInPageQuiet(a))) failed++; }
  }));
  return failed;
}
const signInPageQuiet = async (a: Account) => { await signInPage(a, false); return Boolean(a.token); };

// ---------------------------------------------------------------- scenarios

async function runSessions(offsets: number[], fn: (i: number) => Promise<void>): Promise<void> {
  const start = performance.now();
  const running = new Set<Promise<void>>();
  for (let i = 0; i < offsets.length; i++) {
    const wait = offsets[i]! - (performance.now() - start);
    if (wait > 0) await sleep(wait);
    const p: Promise<void> = fn(i).catch(() => undefined).finally(() => running.delete(p));
    running.add(p);
  }
  await Promise.all(running);
}

/** The parent pages (apps/web/src/api/ApiParent.tsx -> packages/shared/src/api/parentApi.ts): Home, then Homework, Fees, Attendance. */
async function parentSession(acct: Account, range: [number, number]): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  let kids: string[] = [];
  await page("page: parent Home", async (c) => {
    const [kidsRes] = await Promise.all([
      c.call(acct, "GET", t("/me/children")),
      c.call(acct, "GET", t("/communications/announcements/inbox"), { query: { limit: "50" } }),
    ]);
    kids = (kidsRes.json?.children ?? []).map((k: any) => k.learner_id);
    await Promise.all(kids.flatMap((id) => [
      c.call(acct, "GET", t(`/me/children/${id}/fees`)),
      c.call(acct, "GET", t(`/me/children/${id}/attendance`)),
      c.call(acct, "GET", t(`/me/children/${id}/results`)),
      c.call(acct, "GET", t(`/me/children/${id}/attendance`), { query: { from: today, to: today } }),
      c.call(acct, "GET", t(`/me/children/${id}/behaviour`)),
    ]));
  });
  await think(range);
  await page("page: parent Homework", async (c) => { await Promise.all(kids.map((id) => c.call(acct, "GET", t(`/me/children/${id}/homework`)))); });
  await think(range);
  await page("page: parent Fees", async (c) => { await Promise.all(kids.map((id) => c.call(acct, "GET", t(`/me/children/${id}/fees`)))); });
  await think(range);
  await page("page: parent Attendance", async (c) => { await Promise.all(kids.map((id) => c.call(acct, "GET", t(`/me/children/${id}/attendance`)))); });
}

/** A teacher opens the register for their class, then saves it: one POST per learner, 4 at a time (ATTENDANCE_WRITE_CONCURRENCY). */
async function registerSession(i: number, date: string, range: [number, number]): Promise<void> {
  const acct = teachers[i]!;
  const classId: string | undefined = USERS.teachers[i]?.primaryClassId;
  let learners: any[] = [];
  await page("page: teacher opens register", async (c) => {
    await Promise.all([
      c.call(acct, "GET", t("/academic-years"), { query: { limit: "200" } }),
      c.paged(acct, "/v1/rbac/permissions"),
      c.paged(acct, t("/classes"), { active: "true" }),
      c.paged(acct, t("/teaching-assignments"), { active: "true" }),
      c.call(acct, "GET", t("/staff/me")),
      c.call(acct, "GET", t("/attendance-settings")),
    ]);
    const [roster] = await Promise.all([
      c.paged(acct, t("/me/teaching/learners"), { classId }),
      c.call(acct, "GET", t("/attendance-registers"), { query: { classId, takenOn: date, limit: "200" } }),
    ]);
    learners = roster;
  });
  await think(range);
  if (!classId) return;
  await page("page: teacher saves register", async (c) => {
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < learners.length) {
        const l = learners[next++]!;
        const id = l.learner_id ?? l.id;
        await c.call(acct, "POST", t("/attendance-registers"), { body: { learner_id: id, class_id: classId, term_id: USERS.termId, taken_on: date, mark: next % 17 === 0 ? "absent" : "present", note: null, marked_at: new Date().toISOString(), session: "morning" } });
      }
    }));
  });
}

/** The office pages: the admin dashboard (apiFetchOverviewBasics + register days), the People list, the Fees list. */
async function officeSession(acct: Account, range: [number, number]): Promise<void> {
  await page("page: office dashboard", async (c) => {
    await Promise.all([
      c.call(acct, "GET", t("/academic-years"), { query: { limit: "200" } }),
      c.call(acct, "GET", t("/academic-terms"), { query: { limit: "200" } }),
      c.paged(acct, t("/classes"), { active: "true", academicYearId: USERS.yearId }),
      c.paged(acct, t("/learners"), { active: "true" }),
      c.paged(acct, t("/class-memberships"), { active: "true" }),
      c.paged(acct, t("/staff"), { active: "true" }),
      c.paged(acct, t("/finance/invoices"), { termId: USERS.termId }),
      c.call(acct, "GET", t("/attendance-registers"), { query: { session: "morning", limit: "1" } }),
      c.call(acct, "GET", t("/attendance-registers"), { query: { session: "afternoon", limit: "1" } }),
      c.call(acct, "GET", t("/attendance-settings")),
    ]);
  });
  await think(range);
  await page("page: office People list", async (c) => {
    await Promise.all([c.paged(acct, t("/learners"), { active: "true" }), c.paged(acct, t("/class-memberships"), { active: "true" }), c.paged(acct, t("/guardians"), { active: "true" })]);
  });
  await think(range);
  await page("page: office Fees", async (c) => {
    await Promise.all([c.paged(acct, t("/finance/invoices"), { termId: USERS.termId }), c.paged(acct, t("/finance/fee-items"), { termId: USERS.termId }), c.paged(acct, t("/finance/proofs"), { status: "pending" })]);
  });
}

// ---------------------------------------------------------------- monitoring

interface Series { cpu: Array<{ t: number; cpuPct: number; rssMB: number }>; db: Array<{ t: number; cpuPct: number; memMB: number }>; conns: Array<{ t: number; total: number; active: number; idleInTx: number }> }
const series: Series = { cpu: [], db: [], conns: [] };
let sql: Awaited<ReturnType<typeof topSql>> = [];
const children: ChildProcess[] = [];
let monitoring = true;

const pgsql = (sql: string) => new Promise<string>((res, rej) => execFile("docker", ["exec", stack.pgName, "psql", "-U", "postgres", "-d", "figbloom_api", "-At", "-F", "|", "-c", sql], { windowsHide: true, maxBuffer: 1 << 24 }, (e, out) => (e ? rej(e) : res(out))));

async function topSql(): Promise<Array<{ calls: number; totalMs: number; meanMs: number; rows: number; query: string }>> {
  if (!stack.pgName) return [];
  const out = await pgsql("select calls, round(total_exec_time::numeric), round(mean_exec_time::numeric,2), rows, left(regexp_replace(query,'[[:space:]]+',' ','g'),170) from pg_stat_statements where dbid=(select oid from pg_database where datname='figbloom_api') and query not ilike '%pg_stat_statements%' order by total_exec_time desc limit 12").catch(() => "");
  return out.trim().split(/\r?\n/).filter(Boolean).map((l) => { const [calls, totalMs, meanMs, rows, ...q] = l.split("|"); return { calls: Number(calls), totalMs: Number(totalMs), meanMs: Number(meanMs), rows: Number(rows), query: q.join("|") }; });
}

function startMonitors(): void {
  if (stack.apiPid && process.platform === "win32") {
    const ps = `$id=${Number(stack.apiPid)}; while($true){ $p=Get-Process -Id $id -ErrorAction SilentlyContinue; if(-not $p){break}; [Console]::Out.WriteLine(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).ToString()+','+$p.TotalProcessorTime.TotalMilliseconds+','+$p.WorkingSet64); Start-Sleep -Milliseconds 1000 }`;
    const ch = spawn("powershell", ["-NoProfile", "-Command", ps], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    children.push(ch);
    let prev: { at: number; cpu: number } | null = null;
    let buf = "";
    ch.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const [at, cpuMs, rss] = line.split(",").map(Number);
        if (at === undefined || cpuMs === undefined || rss === undefined || Number.isNaN(at)) continue;
        if (prev && at > prev.at) series.cpu.push({ t: now(), cpuPct: ((cpuMs - prev.cpu) / (at - prev.at)) * 100, rssMB: rss / 1048576 });
        prev = { at, cpu: cpuMs };
      }
    });
  }
  if (stack.pgName) {
    const loop = async (fn: () => Promise<void>, ms: number) => { while (monitoring) { await fn().catch(() => undefined); await sleep(ms); } };
    const sh = (cmd: string, args: string[]) => new Promise<string>((res, rej) => execFile(cmd, args, { windowsHide: true }, (e, out) => (e ? rej(e) : res(out))));
    void loop(async () => {
      const out = (await sh("docker", ["exec", stack.pgName, "psql", "-U", "postgres", "-d", "figbloom_api", "-At", "-F", ",", "-c", "select count(*), count(*) filter (where state='active'), count(*) filter (where state='idle in transaction') from pg_stat_activity where datname='figbloom_api' and usename='figbloom_app'"])).trim();
      const [total, active, idleInTx] = out.split(",").map(Number);
      series.conns.push({ t: now(), total: total!, active: active!, idleInTx: idleInTx! });
    }, 1500);
    void loop(async () => {
      const out = (await sh("docker", ["stats", "--no-stream", "--format", "{{.CPUPerc}}|{{.MemUsage}}", stack.pgName])).trim();
      const [cpu, mem] = out.split("|");
      const memMB = Number(/([\d.]+)MiB/.exec(mem ?? "")?.[1] ?? NaN) || Number(/([\d.]+)GiB/.exec(mem ?? "")?.[1] ?? NaN) * 1024;
      series.db.push({ t: now(), cpuPct: parseFloat(cpu ?? "0"), memMB });
    }, 500);
  }
  // 5 per second: how long a request that needs no database work waits. When the API is busy this grows first.
  void (async () => { while (monitoring) { const s = performance.now(); const r = await fetch(`${API}/readyz`).catch(() => null); rec.request({ route: "probe GET /readyz (every 200 ms)", status: r?.status ?? 0, ms: performance.now() - s, at: s - T0 }); await r?.text().catch(() => ""); await sleep(200); } })();
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const [thinkParents, thinkOffice, thinkRegister] = [parseRange(flag("think", "2-5")!), parseRange(flag("think", "3-8")!), parseRange(flag("think", "5-15")!)];
  const windowMs = WINDOW_S * 1000;
  const date = flag("date") ?? USERS.registerDates[num("date-index", 0)];
  const nParents = Math.min(num(scenario === "mixed" ? "parents" : "sessions", 500), 100000);
  const nTeachers = Math.min(scenario === "mixed" ? num("teachers", 32) : num("sessions", 40), teachers.length);
  // The seed could make only the principal (a school administrator needs a second-step code per sign-in); the office virtual
  // users below share that one session. The server sees one session making all of their requests.
  const nOffice = num("office", 8);
  const officeAccts = Array.from({ length: nOffice }, (_, i) => admins[i % admins.length]!);
  const rounds = num("rounds", 3);
  const nSignins = scenario === "mixed" ? num("signins", 100) : num("sessions", teachers.length + parents.length);

  // Sign everyone in first (not measured) except when sign-in is what is measured.
  const need: Account[] = [];
  if (scenario === "parents" || scenario === "mixed") need.push(...parents);
  if (scenario === "register" || scenario === "mixed") need.push(...teachers.slice(0, nTeachers));
  if (scenario === "office" || scenario === "mixed") need.push(...new Set(officeAccts));
  const pre0 = performance.now();
  const preFailed = await preLogin(need);
  console.log(`pre-window sign-in: ${need.length} accounts in ${Math.round(performance.now() - pre0)} ms, ${preFailed} failed (not part of the results)`);

  startMonitors();
  await sleep(2000); // a quiet baseline for the probes
  if (stack.pgName) await pgsql("select pg_stat_statements_reset()").catch(() => undefined); // so the SQL table below covers the window only
  const runStart = now();
  console.log(`scenario ${scenario}: window ${WINDOW_S}s on ${API}`);
  const jobs: Array<Promise<void>> = [];
  if (scenario === "signin" || scenario === "mixed") {
    const all = [...teachers, ...parents]; // office users answer a one-time code at every sign-in, which cannot be repeated inside 30 s
    const list = Array.from({ length: nSignins }, (_, i) => all[(i * 7) % all.length]!);
    // Fresh account objects: signing in again must not reuse a token.
    jobs.push(runSessions(arrivalOffsets(list.length, windowMs), async (i) => { const a = { ...list[i]!, token: undefined }; await signInPage(a, true); }));
  }
  if (scenario === "parents" || scenario === "mixed") {
    jobs.push(runSessions(arrivalOffsets(nParents, windowMs), (i) => parentSession(parents[i % parents.length]!, thinkParents)));
  }
  if (scenario === "register" || scenario === "mixed") {
    jobs.push(runSessions(arrivalOffsets(nTeachers, windowMs), (i) => registerSession(i, date, thinkRegister)));
  }
  if (scenario === "office" || scenario === "mixed") {
    const seq = Array.from({ length: nOffice * rounds }, (_, i) => officeAccts[i % nOffice]!);
    jobs.push(runSessions(arrivalOffsets(seq.length, windowMs), (i) => officeSession(seq[i]!, thinkOffice)));
  }
  await Promise.all(jobs);
  const runEnd = now();
  monitoring = false;
  for (const ch of children) ch.kill();
  await sleep(300);
  sql = await topSql();
  report(runStart, runEnd, { nParents, nTeachers, nOffice, rounds, nSignins, date });
}

const fmt = (n: number) => (Number.isFinite(n) ? n.toFixed(n < 10 ? 1 : 0) : "-");

function report(runStart: number, runEnd: number, params: Record<string, unknown>): void {
  const real = rec.requests.filter((s) => !s.route.startsWith("probe") && s.at >= runStart - 1);
  const probes = rec.requests.filter((s) => s.route.startsWith("probe") && s.at >= runStart);
  const wall = (runEnd - runStart) / 1000;
  const byRoute = groupBy(real, (s) => s.route);
  const byStatus = groupBy(real, (s) => String(s.status)).map((g) => ({ status: g.key, count: g.summary.count }));
  const pages = groupBy(rec.pages, (s) => s.route);
  const inWindow = (x: { t: number }) => x.t >= runStart && x.t <= runEnd;
  const cpu = series.cpu.filter(inWindow), db = series.db.filter(inWindow), conns = series.conns.filter(inWindow);
  const max = (a: number[]) => (a.length ? Math.max(...a) : NaN);
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
  const apiCpuSeconds = cpu.reduce((acc, s) => acc + s.cpuPct / 100, 0); // 1 s samples
  const result = {
    label: flag("label", scenario), scenario, params, window_s: WINDOW_S, wall_s: wall, api: API, startedAt: new Date(Date.now() - now()).toISOString(),
    rateLimits: stack.rateLimits ?? "unknown",
    totals: { requests: real.length, requestsPerSecond: throughput(real), errorRate: errorRate(real), statuses: byStatus, latency: summarise(real.map((s) => s.ms)) },
    pages: pages.map((g) => ({ page: g.key, ...g.summary, statuses: g.statuses, errors: g.errors })),
    routes: byRoute.map((g) => ({ route: g.key, ...g.summary, statuses: g.statuses, errors: g.errors })),
    probe: { ...summarise(probes.map((s) => s.ms)), errors: probes.filter((s) => s.status !== 200).length },
    monitor: {
      apiCpuPct: { mean: mean(cpu.map((s) => s.cpuPct)), max: max(cpu.map((s) => s.cpuPct)), samples: cpu.length, note: "100 = one core fully busy" },
      apiCpuSecondsTotal: apiCpuSeconds, apiCpuMsPerRequest: real.length ? (apiCpuSeconds * 1000) / real.length : NaN,
      apiRssMB: { max: max(cpu.map((s) => s.rssMB)) },
      dbContainerCpuPct: { mean: mean(db.map((s) => s.cpuPct)), max: max(db.map((s) => s.cpuPct)), note: "docker stats: 100 = one core" },
      dbContainerMemMB: { max: max(db.map((s) => s.memMB)) },
      dbConnections: { maxTotal: max(conns.map((s) => s.total)), maxActive: max(conns.map((s) => s.active)), maxIdleInTx: max(conns.map((s) => s.idleInTx)), meanActive: mean(conns.map((s) => s.active)) },
    },
    topSql: sql,
    series,
  };
  const out = resolve(process.cwd(), flag("out", `test-results/load/result-${flag("label", scenario)}.json`)!);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + "\n");

  console.log(`\n=== ${result.label}: ${real.length} requests in ${fmt(wall)} s (${fmt(result.totals.requestsPerSecond)}/s), error rate ${(result.totals.errorRate * 100).toFixed(2)}%, statuses ${byStatus.map((s) => `${s.status}x${s.count}`).join(" ")}`);
  console.log("pages (what a person waits for)");
  for (const p of result.pages) console.log(`  ${p.page.padEnd(34)} n=${String(p.count).padStart(5)} p50=${fmt(p.p50).padStart(6)} p95=${fmt(p.p95).padStart(6)} p99=${fmt(p.p99).padStart(6)} max=${fmt(p.max).padStart(6)} ms  ${Object.entries(p.statuses).map(([k, v]) => `${k}x${v}`).join(" ")}`);
  console.log("routes (ms)");
  for (const r of result.routes.slice(0, 22)) console.log(`  ${r.route.slice(0, 62).padEnd(62)} n=${String(r.count).padStart(5)} p50=${fmt(r.p50).padStart(5)} p95=${fmt(r.p95).padStart(5)} p99=${fmt(r.p99).padStart(5)}  ${Object.entries(r.statuses).map(([k, v]) => `${k}x${v}`).join(" ")}`);
  console.log(`probe /readyz: p50=${fmt(result.probe.p50)} p95=${fmt(result.probe.p95)} p99=${fmt(result.probe.p99)} max=${fmt(result.probe.max)} ms`);
  const m = result.monitor;
  console.log(`API cpu mean ${fmt(m.apiCpuPct.mean)}% max ${fmt(m.apiCpuPct.max)}% (100 = 1 core), ${fmt(m.apiCpuMsPerRequest)} ms cpu/request, rss max ${fmt(m.apiRssMB.max)} MB; db container cpu mean ${fmt(m.dbContainerCpuPct.mean)}% max ${fmt(m.dbContainerCpuPct.max)}%; db connections max ${m.dbConnections.maxTotal} (active max ${m.dbConnections.maxActive}, idle-in-tx max ${m.dbConnections.maxIdleInTx})`);
  console.log("top SQL in the window (pg_stat_statements; nested statements inside functions are counted too)");
  for (const q of sql.slice(0, 8)) console.log(`  calls=${String(q.calls).padStart(6)} total=${String(q.totalMs).padStart(7)}ms mean=${String(q.meanMs).padStart(7)}ms  ${q.query.slice(0, 110)}`);
  console.log(`result written to ${out}`);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
