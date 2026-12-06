// What extract.mjs reads for homework, learning materials and announcements. Kept apart from extract.mjs (which runs
// when it is started) so the queries can be tested: every statement here is a plain SELECT, and a test sends each one
// through the same read-only guard (guardClient, lib/inventory.mjs) that the inventory uses.
//
// The three big tables are read a page at a time (keyset, no OFFSET) and written as JSON lines, never held whole. They
// are sorted by school, then by the moment the row was written (announcements: the moment it was sent), then id, which
// is the order the loader walks them in. The sort moment is read as TEXT and sent back as a timestamp, because a
// JavaScript Date keeps milliseconds and Postgres keeps microseconds: two rows written in the same millisecond would
// otherwise be skipped or read twice at a page boundary.
//
// Only the columns the copy uses are read. Who set a homework item, who wrote an announcement, a material's file name,
// path and size are not read at all (the API cannot keep them: see README.md, "What the API cannot keep"). The hand-in
// marks, the read receipts and the attachments are read as COUNTS per school, so the plan can say how many rows have
// nowhere to go; no row of those tables leaves the database.
import { appendFileSync, writeFileSync } from "node:fs";

export const CONTENT_PAGE_SIZE = 5000;

/** The streamed tables. `kind` is the name the loader uses; `file` is the snapshot file. */
export const CONTENT_STREAMS = [
  {
    kind: "homework",
    file: "assignments.jsonl",
    table: "assignments",
    sortExpr: "created_at",
    columns: "id, tenant_id, class_id, subject_id, title, body, due_on, hand_in, parent_guide, created_at",
  },
  {
    kind: "materials",
    file: "learning_materials.jsonl",
    table: "learning_materials",
    optionalTable: "learning_materials",
    sortExpr: "created_at",
    // has_file: the row holds an uploaded file (which needs the storage bucket) rather than a link. The path and name stay behind.
    columns: "id, tenant_id, class_id, subject_id, title, description, kind, url, (file_path is not null) as has_file, published_at, created_at",
  },
  {
    kind: "announcements",
    file: "announcements.jsonl",
    table: "announcements",
    sortExpr: "coalesce(published_at, created_at)",
    columns: "id, tenant_id, subject, body, audience, channels, published_at, created_at",
  },
];

/** One page of one streamed table. `stream` comes from CONTENT_STREAMS above, never from input. */
export function contentPageSql(stream) {
  return `select ${stream.columns}, ${stream.sortExpr}::text as sort_at
            from public.${stream.table}
           where tenant_id = any($1)
             and ($2::uuid is null or (tenant_id, ${stream.sortExpr}, id) > ($2::uuid, $3::timestamptz, $4::uuid))
           order by tenant_id, ${stream.sortExpr}, id
           limit $5`;
}

/** Writes every row of one streamed table to `file` as JSON lines, one page at a time. Returns the row count. */
export async function extractContentStream(client, stream, ids, file, pageSize = CONTENT_PAGE_SIZE) {
  writeFileSync(file, "");
  let after = [null, null, null];
  let total = 0;
  for (;;) {
    const { rows } = await client.query(contentPageSql(stream), [ids, ...after, pageSize]);
    if (rows.length === 0) break;
    appendFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    total += rows.length;
    const last = rows.at(-1);
    after = [last.tenant_id, last.sort_at, last.id];
    if (rows.length < pageSize) break;
  }
  return total;
}

/**
 * Counts per school of what the API cannot take. Aggregates only: no name, no person, no file name.
 * The hand-in and read tables have no tenant column of their own, so they are joined to their parent.
 */
export const CONTENT_COUNTS = [
  {
    name: "homework_hand_ins",
    sql: `select a.tenant_id, count(*)::int as n, count(*) filter (where s.file_path is not null)::int as with_file
            from public.assignment_submissions s
            join public.assignments a on a.id = s.assignment_id
           where a.tenant_id = any($1)
           group by a.tenant_id`,
  },
  {
    name: "announcement_reads",
    sql: `select a.tenant_id, count(*)::int as n
            from public.announcement_reads r
            join public.announcements a on a.id = r.announcement_id
           where a.tenant_id = any($1)
           group by a.tenant_id`,
  },
  {
    name: "attachments",
    optionalTable: "attachments",
    sql: `select tenant_id,
                 count(*) filter (where announcement_id is not null)::int as on_announcements,
                 count(*) filter (where assignment_id is not null)::int as on_homework
            from public.attachments
           where tenant_id = any($1)
           group by tenant_id`,
  },
];

/** Reads the counts. `hasTable(name)` says whether this database has an optional table. Returns { [tenant id]: { ... } }. */
export async function extractContentCounts(client, ids, hasTable) {
  const out = {};
  const slot = (tenantId) => (out[tenantId] ??= {});
  for (const spec of CONTENT_COUNTS) {
    if (spec.optionalTable && !(await hasTable(spec.optionalTable))) continue;
    const { rows } = await client.query(spec.sql, [ids]);
    for (const r of rows) {
      const s = slot(r.tenant_id);
      if (spec.name === "homework_hand_ins") {
        s.homework_hand_ins = Number(r.n);
        s.homework_hand_ins_with_file = Number(r.with_file);
      } else if (spec.name === "announcement_reads") {
        s.announcement_reads = Number(r.n);
      } else {
        s.attachments_on_announcements = Number(r.on_announcements);
        s.attachments_on_homework = Number(r.on_homework);
      }
    }
  }
  return out;
}
