// The queries extract.mjs runs, kept apart from it (which starts a connection when run) so a test can send every one
// through the read-only guard (guardClient, lib/inventory.mjs). Nothing here connects to anything.
import { appendFileSync, writeFileSync } from "node:fs";

/** The tables, in the order the loader needs them. Each query takes the list of tenant ids as $1. */
export const EXTRACTS = [
  {
    name: "organizations",
    sql: `select * from public.organizations
          where id in (select organization_id from public.tenants where id = any($1))
          order by created_at, id`,
  },
  {
    name: "tenants",
    sql: `select * from public.tenants where id = any($1) order by created_at, id`,
  },
  {
    name: "terms",
    sql: `select * from public.terms where tenant_id = any($1) order by tenant_id, year, index`,
  },
  {
    name: "classes",
    sql: `select * from public.classes where tenant_id = any($1) order by tenant_id, form_level, stream nulls first, name`,
  },
  {
    name: "subjects",
    sql: `select * from public.subjects where tenant_id = any($1) order by tenant_id, code, id`,
  },
  {
    // Staff, parents, students with a login and the drivers/guards: everyone with a profile at the school.
    name: "profiles",
    sql: `select * from public.profiles where tenant_id = any($1) order by tenant_id, role, created_at, id`,
  },
  {
    name: "students",
    sql: `select * from public.students where tenant_id = any($1) order by tenant_id, admission_no, id`,
  },
  {
    name: "guardians",
    sql: `select * from public.guardians where tenant_id = any($1) order by tenant_id, student_id, profile_id`,
  },
  {
    name: "teaching_assignments",
    sql: `select * from public.teaching_assignments where tenant_id = any($1) order by tenant_id, id`,
  },
  // The three below came with the afternoon register and early sign-out migrations (Nov 2026). A database that
  // has not had them yet (an older Supabase) has no such table: it is written as empty, and the manifest says so.
  {
    name: "attendance_settings",
    optionalTable: "attendance_settings",
    sql: `select * from public.attendance_settings where tenant_id = any($1) order by tenant_id`,
  },
  {
    name: "early_sign_outs",
    optionalTable: "early_sign_outs",
    sql: `select * from public.early_sign_outs where tenant_id = any($1) order by tenant_id, taken_on, signed_out_at, id`,
  },
  {
    name: "early_sign_out_collectors",
    optionalTable: "early_sign_out_collectors",
    sql: `select * from public.early_sign_out_collectors where tenant_id = any($1) order by tenant_id, sign_out_id`,
  },
  {
    name: "fee_invoices",
    optionalTable: "fee_invoices",
    sql: `select id, tenant_id, student_id, term_id, total_cents, paid_cents, charges_cents, due_on, status
            from public.fee_invoices
           where tenant_id = any($1)
           order by tenant_id, student_id, term_id`,
  },
];

/**
 * The attendance registers: the biggest tables by rows, so they are read a page at a time (keyset, no OFFSET) and
 * written as JSON lines, never held whole. Sorted by school, class, day, learner: the order the loader walks them in
 * (one class-day at a time). (student_id, taken_on) is unique, so this order is total.
 */
export const STREAMED = [
  { name: "attendance", table: "attendance" },
  { name: "attendance_afternoon", table: "attendance_afternoon", optionalTable: "attendance_afternoon" },
];

export const PAGE_SIZE = 5000;

export function streamedPageSql(table) {
  // `table` comes from STREAMED above, never from input.
  return `select * from public.${table}
          where tenant_id = any($1)
            and ($2::uuid is null or (tenant_id, class_id, taken_on, student_id) > ($2::uuid, $3::uuid, $4::date, $5::uuid))
          order by tenant_id, class_id, taken_on, student_id
          limit $6`;
}

/** Writes every row of one streamed table to `file` as JSON lines, one page at a time. Returns the row count. */
export async function extractStreamed(client, table, ids, file, pageSize = PAGE_SIZE) {
  writeFileSync(file, "");
  let after = [null, null, null, null];
  let total = 0;
  for (;;) {
    const { rows } = await client.query(streamedPageSql(table), [ids, ...after, pageSize]);
    if (rows.length === 0) break;
    appendFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    total += rows.length;
    const last = rows.at(-1);
    after = [last.tenant_id, last.class_id, last.taken_on, last.student_id];
    if (rows.length < pageSize) break;
  }
  return total;
}
