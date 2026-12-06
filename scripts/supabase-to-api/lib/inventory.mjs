// Read-only inventory of a Supabase database: how many rows each school holds in every table, and a few readiness
// counts for the move. COUNTS ONLY. No query here selects a name, an e-mail, a phone number, an admission number or
// the id of a person; every statement is an aggregate (`count`) or reads the school's own slug, id and status.
//
// Read-only by construction, in three layers:
//   1. the connection is opened with default_transaction_read_only = on and BEGIN READ ONLY (see runInventory);
//   2. every statement goes through guardClient, which refuses anything that is not a plain SELECT (or one of the
//      four fixed session statements), before it reaches the database;
//   3. table names are discovered from information_schema and always quoted as identifiers.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The only non-SELECT statements the run may send: they set up and close the read-only transaction. */
const SESSION_STATEMENTS = new Set([
  "SET default_transaction_read_only = on",
  "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ",
  "SET LOCAL statement_timeout = '60s'",
  "ROLLBACK",
]);

const FORBIDDEN_WORDS =
  /\b(into|insert|update|delete|alter|create|drop|truncate|grant|revoke|copy|call|do|vacuum|reindex|lock|set|reset|listen|notify|execute|prepare|comment|for\s+(update|share|no\s+key\s+update|key\s+share))\b/i;
const FORBIDDEN_FUNCTIONS = /\b(set_config|nextval|setval|pg_sleep|pg_terminate_backend|pg_cancel_backend|pg_advisory\w*|lo_\w+|dblink\w*)\b/i;

/** Throws unless `sql` is one plain SELECT (or a fixed session statement). Quoted names and strings are ignored. */
export function assertReadOnlySql(sql) {
  const text = String(sql).trim();
  if (SESSION_STATEMENTS.has(text)) return;
  const bare = text
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/;\s*$/, "");
  if (!/^select\b/i.test(bare)) throw new Error(`inventory is read-only: refused a statement that is not a SELECT (${bare.slice(0, 40)})`);
  if (bare.includes(";")) throw new Error("inventory is read-only: refused more than one statement in one call");
  if (FORBIDDEN_WORDS.test(bare) || FORBIDDEN_FUNCTIONS.test(bare)) {
    throw new Error("inventory is read-only: refused a SELECT that could write or take a lock");
  }
}

/** Wraps a pg-style client so that nothing but a read reaches it. */
export function guardClient(client) {
  return {
    async query(sql, params) {
      assertReadOnlySql(sql);
      return client.query(sql, params);
    },
  };
}

export const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Supabase roles that the tool copies as staff (same list as lib/mapping.mjs). */
const STAFF_ROLES = ["school_admin", "teacher", "driver", "staff", "guard", "receptionist"];

/**
 * Whether the tool copies a table. Matches README.md, "What is carried". Anything not listed is "no".
 * `students` is "yes" for the learner and placement; address, identity numbers, photo, nationality are not carried.
 */
export const CARRIED = {
  terms: { carried: "yes", note: "academic years and terms" },
  classes: { carried: "yes", note: "all placed in the current year" },
  profiles: { carried: "partly", note: "staff and guardians are copied, without logins; learner logins and driver or guard accounts are not" },
  subjects: { carried: "yes", note: "code, name, core flag, level and year range; the link to a KICD learning area is not" },
  teaching_assignments: { carried: "yes", note: "a teacher for a subject in a class, when the teacher, class and subject are all copied" },
  students: { carried: "yes", note: "learner and class placement; address, identity numbers, photo and nationality are not" },
  guardians: { carried: "yes", note: "one guardian per parent, with links" },
  attendance: { carried: "partly", note: "the morning register with its day and the time it was marked; who marked it is not kept; a register from a class the learner has left, or an earlier year, is blocked" },
  attendance_afternoon: { carried: "partly", note: "as the morning register, and only when the school's own settings take an afternoon register" },
  attendance_settings: { carried: "yes", note: "afternoon register on or off, and how percentages are counted" },
  early_sign_outs: { carried: "partly", note: "only a sign-out from the day of the copy: the API dates a sign-out itself" },
  early_sign_out_collectors: { carried: "partly", note: "goes with its sign-out" },
  assignments: { carried: "partly", note: "homework: class, subject, title, instructions, due date, hand-in method and parent guide; the term is the one the due date falls in; who set it and when is not kept; one whose due date is in no copied term, or whose text is over the API's limits, is blocked" },
  assignment_submissions: { carried: "no", note: "hand-in marks: the API takes one only from the learner's own login or a parent's, and the copy makes no logins; counted in the plan" },
  learning_materials: { carried: "partly", note: "links (title, description, class, subject, published or draft); an uploaded file is blocked until the API has the file bucket" },
  announcements: { carried: "partly", note: "in-app only, as the school's notice to a whole school, role, class or year; a notice to named people or to guardians-only or learners-only is blocked; sender and sent time are not kept" },
  announcement_reads: { carried: "no", note: "who read a notice: the API records a read only for the person themselves; counted in the plan" },
  attachments: { carried: "no", note: "files and links on homework and announcements: the API has nowhere to put them; counted in the plan" },
};

export const carriedFor = (table) => CARRIED[table] ?? { carried: "no", note: "" };

const BLANK = (col) => `(${col} is null or btrim(${col}) = '')`;

function intRows(rows) {
  return new Map(rows.map((r) => [String(r.tenant_id), r]));
}

/**
 * Runs the inventory on an open connection. `client` is any object with `query(sql, params)` (a pg.Client, or a fake).
 * @param {object} client
 * @param {object} [options]
 * @param {string[]} [options.schools]  slugs; default every school
 * @param {string} [options.sourceHost]
 * @param {Date} [options.now]
 */
export async function runInventory(client, options = {}) {
  const db = guardClient(client);
  await db.query("SET default_transaction_read_only = on");
  await db.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
  try {
    await db.query("SET LOCAL statement_timeout = '60s'");
    return await collect(db, options);
  } finally {
    await db.query("ROLLBACK");
  }
}

async function collect(db, options) {
  const wanted = options.schools?.length ? options.schools : null;

  const tenants = (
    await db.query(
      `select id::text as id, slug::text as slug, status::text as status from public.tenants
       where ($1::text[] is null or slug = any($1::text[])) order by created_at, id`,
      [wanted],
    )
  ).rows;
  if (wanted) {
    const missing = wanted.filter((s) => !tenants.some((t) => t.slug === s));
    if (missing.length) throw new Error(`No school with slug: ${missing.join(", ")}`);
  }
  const ids = tenants.map((t) => t.id);

  // Every column of every ordinary public table: this finds the tables that carry tenant_id, and tells the readiness
  // queries which columns this database has (an older or newer schema must not abort the run).
  const columnRows = (
    await db.query(
      `select c.table_name::text as table_name, c.column_name::text as column_name, c.data_type::text as data_type
         from information_schema.columns c
         join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
        where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
        order by c.table_name, c.ordinal_position`,
    )
  ).rows;
  const columns = new Map();
  const tenantColumnType = new Map();
  for (const r of columnRows) {
    if (!columns.has(r.table_name)) columns.set(r.table_name, new Set());
    columns.get(r.table_name).add(r.column_name);
    if (r.column_name === "tenant_id") tenantColumnType.set(r.table_name, r.data_type);
  }
  const has = (table, ...cols) => cols.every((c) => columns.get(table)?.has(c));

  const skipped = [];
  const tables = [];
  for (const [table, type] of [...tenantColumnType].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (type !== "uuid") skipped.push({ table, reason: `tenant_id is ${type}, not uuid` });
    else tables.push(table);
  }

  const role = (await db.query("select (rolsuper or rolbypassrls) as bypass from pg_roles where rolname = current_user")).rows[0];

  const schools = new Map(tenants.map((t) => [t.id, { slug: t.slug, id: t.id, status: t.status, tables: {}, readiness: {} }]));

  // ---- rows per table per school ----
  for (const table of tables) {
    const { rows } = await db.query(
      `select tenant_id::text as tenant_id, count(*)::int as n from public.${quoteIdent(table)}
        where tenant_id = any($1::uuid[]) group by tenant_id`,
      [ids],
    );
    const byTenant = intRows(rows);
    for (const s of schools.values()) s.tables[table] = Number(byTenant.get(s.id)?.n ?? 0);
  }

  // ---- readiness counts (no personal data: counts of rows that lack a value) ----
  const notes = [];
  const setAll = (key, rowsByTenant, pick) => {
    for (const s of schools.values()) s.readiness[key] = rowsByTenant ? pick(rowsByTenant.get(s.id)) : null;
  };
  const num = (v) => (v === undefined || v === null ? 0 : Number(v));

  if (has("students", "tenant_id")) {
    const archived = [has("students", "active") ? "active = false" : null, has("students", "archived_at") ? "archived_at is not null" : null]
      .filter(Boolean)
      .join(" or ") || "false";
    const noGender = has("students", "gender")
      ? `(gender is null or lower(btrim(gender)) not in ('male','m','boy','female','f','girl'))`
      : null;
    const noDob = has("students", "date_of_birth") ? "date_of_birth is null" : null;
    const { rows } = await db.query(
      `select tenant_id::text as tenant_id,
              count(*)::int as total,
              count(*) filter (where ${archived})::int as archived,
              ${noGender ? `count(*) filter (where ${noGender})::int` : "null::int"} as no_gender,
              ${noGender ? `count(*) filter (where ${noGender} and not (${archived}))::int` : "null::int"} as no_gender_active,
              ${noDob ? `count(*) filter (where ${noDob})::int` : "null::int"} as no_dob
         from public.students where tenant_id = any($1::uuid[]) group by tenant_id`,
      [ids],
    );
    const by = intRows(rows);
    const nullable = (r, k) => (r?.[k] === null || r?.[k] === undefined ? (r ? null : 0) : Number(r[k]));
    for (const s of schools.values()) {
      const r = by.get(s.id);
      s.readiness.learners = {
        total: num(r?.total),
        active: num(r?.total) - num(r?.archived),
        archived: num(r?.archived),
        no_gender: nullable(r, "no_gender"),
        no_gender_active: nullable(r, "no_gender_active"),
        no_date_of_birth: nullable(r, "no_dob"),
      };
    }
  } else {
    notes.push("no students table with tenant_id: learner counts left out");
  }

  if (has("guardians", "tenant_id", "profile_id") && has("profiles", "id", "tenant_id", "email", "phone")) {
    const { rows } = await db.query(
      `select g.tenant_id::text as tenant_id,
              count(distinct g.profile_id)::int as total,
              count(distinct g.profile_id) filter (where ${BLANK("p.email")})::int as no_email,
              count(distinct g.profile_id) filter (where ${BLANK("p.phone")})::int as no_phone,
              count(distinct g.profile_id) filter (where ${BLANK("p.email")} and ${BLANK("p.phone")})::int as no_email_no_phone
         from public.guardians g
         left join public.profiles p on p.id = g.profile_id and p.tenant_id = g.tenant_id
        where g.tenant_id = any($1::uuid[]) group by g.tenant_id`,
      [ids],
    );
    setAll("guardians", intRows(rows), (r) => ({
      total: num(r?.total),
      no_email: num(r?.no_email),
      no_phone: num(r?.no_phone),
      no_email_and_no_phone: num(r?.no_email_no_phone),
    }));
  } else {
    notes.push("guardians or profiles lack the expected columns: guardian counts left out");
  }

  if (has("profiles", "tenant_id", "role")) {
    const archivedCond = has("profiles", "archived_at") ? "archived_at is not null" : "false";
    const { rows } = await db.query(
      `select tenant_id::text as tenant_id,
              count(*)::int as total,
              count(*) filter (where ${archivedCond})::int as archived
         from public.profiles where tenant_id = any($1::uuid[]) and role::text = any($2::text[]) group by tenant_id`,
      [ids, STAFF_ROLES],
    );
    setAll("staff", intRows(rows), (r) => ({ total: num(r?.total), active: num(r?.total) - num(r?.archived), archived: num(r?.archived) }));
  } else {
    notes.push("profiles lacks tenant_id or role: staff counts left out");
  }

  if (has("terms", "tenant_id", "year")) {
    const { rows } = await db.query(
      `select tenant_id::text as tenant_id, count(*)::int as terms, count(distinct year)::int as years
         from public.terms where tenant_id = any($1::uuid[]) group by tenant_id`,
      [ids],
    );
    const by = intRows(rows);
    for (const s of schools.values()) {
      s.readiness.terms = num(by.get(s.id)?.terms);
      s.readiness.academic_years = num(by.get(s.id)?.years);
    }
  }

  for (const s of schools.values()) {
    s.readiness.classes = s.tables.classes ?? null;
    s.readiness.custom_roles = s.tables.school_roles ?? null;
  }
  if (has("staff_role_assignments", "tenant_id", "profile_id")) {
    const { rows } = await db.query(
      `select tenant_id::text as tenant_id, count(distinct profile_id)::int as n
         from public.staff_role_assignments where tenant_id = any($1::uuid[]) group by tenant_id`,
      [ids],
    );
    setAll("staff_with_role_assignments", intRows(rows), (r) => num(r?.n));
  } else {
    for (const s of schools.values()) s.readiness.staff_with_role_assignments = null;
  }

  const tableList = tables.map((table) => ({ table, ...carriedFor(table) }));
  const totalsByTable = {};
  for (const table of tables) totalsByTable[table] = [...schools.values()].reduce((n, s) => n + (s.tables[table] ?? 0), 0);

  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    source: { host: options.sourceHost ?? null },
    readerBypassesRowLevelSecurity: role ? Boolean(role.bypass) : null,
    schoolCount: tenants.length,
    tables: tableList,
    skippedTables: skipped,
    notes,
    totalsByTable,
    schools: [...schools.values()].map((s) => ({
      slug: s.slug,
      id: s.id,
      status: s.status,
      readiness: s.readiness,
      tables: s.tables,
      rowsNotCarried: tableList.filter((t) => t.carried === "no").reduce((n, t) => n + (s.tables[t.table] ?? 0), 0),
    })),
  };
}

const show = (v) => (v === null || v === undefined ? "n/a" : String(v));

/** A short Markdown report. Counts, slugs and school ids only. */
export function renderMarkdown(inv) {
  const out = [];
  out.push("# Supabase inventory (counts only)", "");
  out.push(`Taken ${inv.generatedAt}. ${inv.schoolCount} school(s). Source host: ${inv.source.host ?? "unknown"}.`, "");
  out.push("This report holds school slugs, school ids and row counts. It holds no name, e-mail, phone, admission number or amount.", "");
  if (inv.readerBypassesRowLevelSecurity === false) {
    out.push(
      "**Warning:** the database role that read this is not a superuser and does not bypass row-level security, so the counts may be lower than the real numbers. Run it again with a role that bypasses row-level security (read only).",
      "",
    );
  }
  for (const n of inv.notes) out.push(`Note: ${n}.`, "");

  out.push("## Readiness per school", "");
  out.push("| School | Status | Learners (active / archived) | No gender | No date of birth | Guardians | No e-mail | No phone | Neither | Staff (active) | Classes | Terms / years | Custom roles | Staff with roles |");
  out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of inv.schools) {
    const r = s.readiness;
    out.push(
      `| ${s.slug} | ${s.status} | ${show(r.learners?.active)} / ${show(r.learners?.archived)} | ${show(r.learners?.no_gender)} | ${show(r.learners?.no_date_of_birth)} | ${show(r.guardians?.total)} | ${show(r.guardians?.no_email)} | ${show(r.guardians?.no_phone)} | ${show(r.guardians?.no_email_and_no_phone)} | ${show(r.staff?.active)} | ${show(r.classes)} | ${show(r.terms)} / ${show(r.academic_years)} | ${show(r.custom_roles)} | ${show(r.staff_with_role_assignments)} |`,
    );
  }
  out.push("", "A learner with no gender cannot be copied until the school supplies it. A guardian with neither e-mail nor phone cannot be invited.", "");

  out.push("## Rows the tool does not carry", "");
  out.push("| School | Rows in tables the tool does not copy |", "|---|---|");
  for (const s of inv.schools) out.push(`| ${s.slug} | ${s.rowsNotCarried} |`);
  out.push("");

  out.push("## Every table with rows, per school", "");
  out.push("The last column says whether the copy tool carries the table (yes, partly, no). Tables with no rows for a school are not listed.", "");
  const byTable = new Map(inv.tables.map((t) => [t.table, t]));
  for (const s of inv.schools) {
    const rows = Object.entries(s.tables).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    out.push(`### ${s.slug} (${s.id})`, "");
    out.push(`${rows.length} of ${Object.keys(s.tables).length} tables hold rows.`, "");
    out.push("| Table | Rows | Carried by the tool? |", "|---|---:|---|");
    for (const [table, n] of rows) out.push(`| ${table} | ${n} | ${byTable.get(table)?.carried ?? "no"} |`);
    out.push("");
  }
  if (inv.skippedTables.length) {
    out.push("## Tables skipped", "");
    for (const t of inv.skippedTables) out.push(`- ${t.table}: ${t.reason}`);
    out.push("");
  }
  return `${out.join("\n")}\n`;
}

/** Writes `inventory-<time>.json` and `inventory-<time>.md` into `dir` (the caller has checked it is outside the repo). */
export function writeReports(dir, inv) {
  mkdirSync(dir, { recursive: true });
  const stamp = inv.generatedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const json = join(dir, `inventory-${stamp}.json`);
  const md = join(dir, `inventory-${stamp}.md`);
  writeFileSync(json, JSON.stringify(inv, null, 2));
  writeFileSync(md, renderMarkdown(inv));
  return { json, md };
}
