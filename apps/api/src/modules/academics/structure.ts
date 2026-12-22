import type { Tx } from "../../db/sql.js";
import { pageQuery, type Page, type PageInput } from "./pagination.js";
import { AppError, conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";

function isoDate(value: Date | string): string {
  if (typeof value === "string") return value.slice(0, 10);
  // node-pg parses a DATE as local midnight. UTC parts shift the calendar day west of UTC.
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, "0");
  const d = String(value.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isoStamp(value: Date | string): string {
  return typeof value === "string" ? value : value.toISOString();
}

function trimRequired(value: string, field: string, max: number): string {
  const t = value.trim();
  if (t.length < 1 || t.length > max) {
    throw validationError(`${field} must be 1–${max} characters`);
  }
  return t;
}

// ── Academic years ──────────────────────────────────────────────────────────

export interface PublicAcademicYear {
  id: string;
  tenantId: string;
  label: string;
  starts_on: string;
  ends_on: string;
  is_current: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Refuses (409) a year that shares a day with another academic year of the school. Both ends are inclusive days: 1 Jan to 31 Dec
 * and then 1 Jan to 31 Dec of the next year is fine, 1 Jan to 31 Dec and then 31 Dec to 30 Nov of the next is not. A year with
 * the same label stays the label's 409 (what the unique index has always answered), whatever its dates. Years already in the
 * table are never examined: reads of a school that already holds overlapping years are unchanged, only a NEW year is checked.
 * The advisory lock is per school and held to the end of the transaction. A row lock cannot do this job: an insert the other
 * transaction has not made yet leaves nothing to lock.
 */
async function assertNoOverlappingAcademicYear(
  tx: Tx,
  input: { tenantId: string; label: string; starts_on: string; ends_on: string },
): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`academic-years:${input.tenantId}`]);
  const sameLabel = await tx.query(
    `SELECT 1 FROM academic_years WHERE tenant_id = $1 AND lower(trim(label)) = lower(trim($2)) LIMIT 1`,
    [input.tenantId, input.label],
  );
  if (sameLabel.rows.length > 0) throw conflict("An academic year with this label already exists");
  const overlapping = await tx.query(
    `SELECT 1 FROM academic_years WHERE tenant_id = $1 AND starts_on <= $3::date AND ends_on >= $2::date LIMIT 1`,
    [input.tenantId, input.starts_on, input.ends_on],
  );
  if (overlapping.rows.length > 0) {
    throw conflict("The dates overlap another academic year of this school. Two academic years cannot share a day.");
  }
}

export async function createAcademicYear(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    label: string;
    starts_on: string;
    ends_on: string;
    is_current?: boolean;
    ip?: string | null;
  },
): Promise<PublicAcademicYear> {
  const label = trimRequired(input.label, "label", 32);
  if (input.ends_on < input.starts_on) {
    throw validationError("ends_on must be on or after starts_on");
  }
  // docs/ACADEMIC-YEARS.md: a school's academic years do not overlap. The check and the insert run in this one
  // transaction, behind a lock that every create of this school takes, so two simultaneous creates cannot both pass.
  await assertNoOverlappingAcademicYear(tx, { tenantId: input.tenantId, label, starts_on: input.starts_on, ends_on: input.ends_on });
  const isCurrent = input.is_current === true;
  if (isCurrent) {
    await tx.query(
      `UPDATE academic_years SET is_current = false, updated_at = now()
       WHERE tenant_id = $1 AND is_current = true`,
      [input.tenantId],
    );
  }
  try {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      label: string;
      starts_on: Date | string;
      ends_on: Date | string;
      is_current: boolean;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      `INSERT INTO academic_years
         (tenant_id, label, starts_on, ends_on, is_current, created_by)
       VALUES ($1, $2, $3::date, $4::date, $5, $6)
       RETURNING id, tenant_id, label, starts_on, ends_on, is_current, created_at, updated_at`,
      [input.tenantId, label, input.starts_on, input.ends_on, isCurrent, input.actorUserId],
    );
    const row = res.rows[0]!;
    await recordSecurityEvent(tx, {
      eventType: "academics.year.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { academicYearId: row.id, label: row.label },
      ip: input.ip,
    });
    return {
      id: row.id,
      tenantId: row.tenant_id,
      label: row.label,
      starts_on: isoDate(row.starts_on),
      ends_on: isoDate(row.ends_on),
      is_current: row.is_current,
      created_at: isoStamp(row.created_at),
      updated_at: isoStamp(row.updated_at),
    };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23505") throw conflict("An academic year with this label already exists");
    throw err;
  }
}

export async function listAcademicYears(
  tx: Tx,
  /** `scopeYearIds`: null = every year; otherwise only these (teacher reads, docs/TEACHER-READS.md). */
  input: { tenantId: string; page: PageInput; scopeYearIds?: string[] | null },
): Promise<Page<PublicAcademicYear>> {
  const scope = input.scopeYearIds ?? null;
  if (scope !== null && scope.length === 0) return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  const res = await pageQuery<{
    id: string;
    tenant_id: string;
    label: string;
    starts_on: Date | string;
    ends_on: Date | string;
    is_current: boolean;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    tx,
    `SELECT id, tenant_id, label, starts_on, ends_on, is_current, created_at, updated_at
     FROM academic_years WHERE tenant_id = $1${scope !== null ? " AND id = ANY($2::uuid[])" : ""}`,
    scope !== null ? [input.tenantId, scope] : [input.tenantId],
    { name: "academic_years", expr: "q.starts_on", type: "date", dir: "desc" },
    input.page,
  );
  return { page: res.page, items: res.rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    label: row.label,
    starts_on: isoDate(row.starts_on),
    ends_on: isoDate(row.ends_on),
    is_current: row.is_current,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  })) };
}

export async function getAcademicYearById(
  tx: Tx,
  input: { tenantId: string; academicYearId: string },
): Promise<PublicAcademicYear> {
  const res = await tx.query<{
    id: string;
    tenant_id: string;
    label: string;
    starts_on: Date | string;
    ends_on: Date | string;
    is_current: boolean;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `SELECT id, tenant_id, label, starts_on, ends_on, is_current, created_at, updated_at
     FROM academic_years WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.academicYearId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Academic year not found");
  return {
    id: row.id,
    tenantId: row.tenant_id,
    label: row.label,
    starts_on: isoDate(row.starts_on),
    ends_on: isoDate(row.ends_on),
    is_current: row.is_current,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

export async function setCurrentAcademicYear(
  tx: Tx,
  input: { tenantId: string; academicYearId: string; actorUserId: string; ip?: string | null },
): Promise<PublicAcademicYear> {
  const existing = await getAcademicYearById(tx, input);
  // A9-11: two concurrent set-current calls would both clear and then both set, and the second would
  // hit the one-current partial unique index (500). Lock the school's years first so they run in turn.
  await tx.query(`SELECT id FROM academic_years WHERE tenant_id = $1 ORDER BY id FOR UPDATE`, [input.tenantId]);
  await tx.query(
    `UPDATE academic_years SET is_current = false, updated_at = now()
     WHERE tenant_id = $1 AND is_current = true`,
    [input.tenantId],
  );
  const res = await tx.query<{
    id: string;
    tenant_id: string;
    label: string;
    starts_on: Date | string;
    ends_on: Date | string;
    is_current: boolean;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `UPDATE academic_years SET is_current = true, updated_at = now()
     WHERE tenant_id = $1 AND id = $2
     RETURNING id, tenant_id, label, starts_on, ends_on, is_current, created_at, updated_at`,
    [input.tenantId, input.academicYearId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Academic year not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.year.current_set",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { academicYearId: row.id, previousCurrentId: existing.is_current ? existing.id : null },
    ip: input.ip,
  });
  return {
    id: row.id,
    tenantId: row.tenant_id,
    label: row.label,
    starts_on: isoDate(row.starts_on),
    ends_on: isoDate(row.ends_on),
    is_current: row.is_current,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

// ── Terms ───────────────────────────────────────────────────────────────────

export interface PublicTerm {
  id: string;
  tenantId: string;
  academic_year_id: string;
  index: number;
  label: string;
  starts_on: string;
  ends_on: string;
  is_current: boolean;
  /** Set when the term was archived (migration 192); null for every term in use. */
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const TERM_COLS = `id, tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current, archived_at,
  created_at, updated_at`;

type TermRow = {
  id: string;
  tenant_id: string;
  academic_year_id: string;
  index: number;
  label: string;
  starts_on: Date | string;
  ends_on: Date | string;
  is_current: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export async function createTerm(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    academic_year_id: string;
    index: number;
    label: string;
    starts_on: string;
    ends_on: string;
    is_current?: boolean;
    ip?: string | null;
  },
): Promise<PublicTerm> {
  if (input.index < 1 || input.index > 4) {
    throw validationError("index must be between 1 and 4");
  }
  const label = trimRequired(input.label, "label", 64);
  if (input.ends_on < input.starts_on) {
    throw validationError("ends_on must be on or after starts_on");
  }
  await getAcademicYearById(tx, {
    tenantId: input.tenantId,
    academicYearId: input.academic_year_id,
  });
  if (input.is_current === true) {
    await tx.query(
      `UPDATE academic_terms SET is_current = false, updated_at = now()
       WHERE tenant_id = $1 AND is_current = true`,
      [input.tenantId],
    );
  }
  try {
    const res = await tx.query<TermRow>(
      `INSERT INTO academic_terms
         (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current, created_by)
       VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, $8)
       RETURNING ${TERM_COLS}`,
      [
        input.tenantId,
        input.academic_year_id,
        input.index,
        label,
        input.starts_on,
        input.ends_on,
        input.is_current === true,
        input.actorUserId,
      ],
    );
    const row = res.rows[0]!;
    await recordSecurityEvent(tx, {
      eventType: "academics.term.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { termId: row.id, academicYearId: row.academic_year_id, index: row.index },
      ip: input.ip,
    });
    return mapTerm(row);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23505") throw conflict("A term with this index already exists for the year");
    if (code === "23503") throw validationError("academic_year_id must belong to this school");
    throw err;
  }
}

function mapTerm(row: TermRow): PublicTerm {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    academic_year_id: row.academic_year_id,
    index: row.index,
    label: row.label,
    starts_on: isoDate(row.starts_on),
    ends_on: isoDate(row.ends_on),
    is_current: row.is_current,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

export async function listTerms(
  tx: Tx,
  /**
   * `scopeYearIds`: null = every term; otherwise only the terms of these years (teacher reads, docs/TEACHER-READS.md).
   * `includeArchived`: an archived term (migration 192) is left out unless asked for.
   */
  input: { tenantId: string; academicYearId?: string; page: PageInput; scopeYearIds?: string[] | null; includeArchived?: boolean },
): Promise<Page<PublicTerm>> {
  const cols = `SELECT ${TERM_COLS} FROM academic_terms`;
  const live = input.includeArchived === true ? "" : " AND archived_at IS NULL";
  const scope = input.scopeYearIds ?? null;
  if (scope !== null && (scope.length === 0 || (input.academicYearId !== undefined && !scope.includes(input.academicYearId)))) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  const res = input.academicYearId
    ? await pageQuery<TermRow>(
        tx,
        `${cols} WHERE tenant_id = $1 AND academic_year_id = $2${live}`,
        [input.tenantId, input.academicYearId],
        { name: "terms_in_year", expr: "q.index", type: "integer", dir: "asc" },
        input.page,
      )
    : await pageQuery<TermRow>(
        tx,
        `${cols} WHERE tenant_id = $1${scope !== null ? " AND academic_year_id = ANY($2::uuid[])" : ""}${live}`,
        scope !== null ? [input.tenantId, scope] : [input.tenantId],
        { name: "terms", expr: "q.starts_on", type: "date", dir: "desc" },
        input.page,
      );
  return { items: res.rows.map(mapTerm), page: res.page };
}

export async function getTermById(
  tx: Tx,
  input: { tenantId: string; termId: string },
): Promise<PublicTerm> {
  const res = await tx.query<TermRow>(
    `SELECT ${TERM_COLS}
     FROM academic_terms WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.termId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Term not found");
  return mapTerm(row);
}

export async function setCurrentTerm(
  tx: Tx,
  input: { tenantId: string; termId: string; actorUserId: string; ip?: string | null },
): Promise<PublicTerm> {
  const target = await getTermById(tx, input);
  if (target.archived_at) throw validationError("An archived term cannot be made the current term");
  // A9-11: serialize concurrent set-current calls (see setCurrentAcademicYear).
  await tx.query(`SELECT id FROM academic_terms WHERE tenant_id = $1 ORDER BY id FOR UPDATE`, [input.tenantId]);
  await tx.query(
    `UPDATE academic_terms SET is_current = false, updated_at = now()
     WHERE tenant_id = $1 AND is_current = true`,
    [input.tenantId],
  );
  const res = await tx.query<TermRow>(
    `UPDATE academic_terms SET is_current = true, updated_at = now()
     WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL
     RETURNING ${TERM_COLS}`,
    [input.tenantId, input.termId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Term not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.term.current_set",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { termId: row.id },
    ip: input.ip,
  });
  return mapTerm(row);
}

export async function updateTerm(
  tx: Tx,
  input: {
    tenantId: string;
    termId: string;
    actorUserId: string;
    label?: string;
    starts_on?: string;
    ends_on?: string;
    ip?: string | null;
  },
): Promise<PublicTerm> {
  const existing = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  if (existing.archived_at) throw validationError("Archived terms cannot be updated");
  const label = input.label !== undefined ? trimRequired(input.label, "label", 64) : existing.label;
  const startsOn = input.starts_on ?? existing.starts_on;
  const endsOn = input.ends_on ?? existing.ends_on;
  if (endsOn < startsOn) {
    throw validationError("ends_on must be on or after starts_on");
  }
  const res = await tx.query<TermRow>(
    `UPDATE academic_terms
        SET label = $3,
            starts_on = $4::date,
            ends_on = $5::date,
            updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL
      RETURNING ${TERM_COLS}`,
    [input.tenantId, input.termId, label, startsOn, endsOn],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Term not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.term.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { termId: row.id, academicYearId: row.academic_year_id },
    ip: input.ip,
  });
  return mapTerm(row);
}

/**
 * Everything that holds a foreign key to `academic_terms.id`, in the words the school uses. A term with a row in ANY of these is "in use"
 * and is not archived (archiveTerm): archiving hides a term from every list, and a term with fees, marks or registers must not vanish from
 * under them. `test/academics.archiveRestore.test.ts` compares this list with the database's own foreign keys, so a table added later that
 * points at a term fails that test until it is named here.
 */
export const TERM_RECORD_SOURCES: ReadonlyArray<{ table: string; column: string; label: string }> = [
  { table: "assessments", column: "term_id", label: "exams and marks" },
  { table: "attendance", column: "term_id", label: "attendance" },
  { table: "attendance_afternoon", column: "term_id", label: "attendance" },
  { table: "cbe_assessments", column: "term_id", label: "competency assessments" },
  { table: "finance_ai_helper_optin_log", column: "term_id", label: "fee helper opt-ins" },
  { table: "finance_ai_helper_optins", column: "term_id", label: "fee helper opt-ins" },
  { table: "finance_arrears_carry_forwards", column: "source_term_id", label: "arrears carried forward" },
  { table: "finance_arrears_carry_forwards", column: "target_term_id", label: "arrears carried forward" },
  { table: "finance_arrears_imports", column: "term_id", label: "imported arrears" },
  { table: "finance_fee_items", column: "term_id", label: "fees" },
  { table: "finance_invoices", column: "term_id", label: "invoices" },
  { table: "he_sections", column: "term_id", label: "course sections" },
  { table: "homework_items", column: "term_id", label: "homework" },
  { table: "learner_competency_ratings", column: "term_id", label: "competency ratings" },
  { table: "report_card_comments", column: "term_id", label: "report card comments" },
  { table: "report_card_publications", column: "term_id", label: "report cards" },
  { table: "timetable_publications", column: "term_id", label: "published timetables" },
  { table: "transport_fare_band_terms", column: "term_id", label: "transport prices" },
];

/** What is recorded against a term, by the school's own words (each once, in the order of TERM_RECORD_SOURCES). Empty = nothing. */
export async function termRecordLabels(tx: Tx, input: { tenantId: string; termId: string }): Promise<string[]> {
  // The table and column names come from the constant above, never from a request; the only parameters are the school and the term.
  const probes = TERM_RECORD_SOURCES.map(
    (s, i) => `SELECT ${i} AS n WHERE EXISTS (SELECT 1 FROM ${s.table} WHERE tenant_id = $1 AND ${s.column} = $2)`,
  ).join(" UNION ALL ");
  const res = await tx.query<{ n: number }>(`SELECT n FROM (${probes}) q ORDER BY n`, [input.tenantId, input.termId]);
  const labels: string[] = [];
  for (const { n } of res.rows) {
    const label = TERM_RECORD_SOURCES[n]!.label;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/**
 * Archive a term made by mistake: it leaves the term lists, cannot be edited or made current, and gives its slot (year and index) back so
 * the term can be made again. Nothing is deleted and nothing is recorded against it (see TERM_RECORD_SOURCES), so nobody loses a figure.
 * Refused: 400 when it is already archived, 409 when it is the current term (make another one current first) and 409 when any fee, invoice,
 * register, mark, homework, report card or other record names it. There is no restore. The term row is locked first, so two archives of the
 * same term, or an archive and a set-current, cannot both succeed.
 */
export async function archiveTerm(
  tx: Tx,
  input: { tenantId: string; termId: string; actorUserId: string; ip?: string | null },
): Promise<PublicTerm> {
  await tx.query(`SELECT 1 FROM academic_terms WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.termId]);
  const current = await getTermById(tx, input);
  if (current.archived_at) throw validationError("Term is already archived");
  if (current.is_current) {
    throw conflict("This is the current term. Make another term the current one first, then archive this one.");
  }
  const used = await termRecordLabels(tx, input);
  if (used.length > 0) {
    const shown = used.length > 4 ? `${used.slice(0, 4).join(", ")} and more` : used.join(", ");
    throw conflict(`This term has records (${shown}), so it cannot be archived. Only a term nothing is recorded against can be.`);
  }
  const res = await tx.query<TermRow>(
    `UPDATE academic_terms SET archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL AND is_current = false
      RETURNING ${TERM_COLS}`,
    [input.tenantId, input.termId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Term not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.term.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { termId: row.id, academicYearId: row.academic_year_id, index: row.index },
    ip: input.ip,
  });
  return mapTerm(row);
}

// ── Subjects ────────────────────────────────────────────────────────────────

export interface PublicSubject {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  /** The level the year range is read within; null = any level (migration 101). */
  education_level: EducationLevel | null;
  /** Lowest form/grade that takes the subject; null = no lower bound. */
  min_form_level: number | null;
  /** Highest form/grade that takes the subject; null = no upper bound. */
  max_form_level: number | null;
  is_core: boolean;
  /**
   * The KICD learning area the subject is linked to (migration 160; set with `PUT .../subjects/{subjectId}/learning-area`);
   * null = not linked. The CBE gradebook turns a subject into its learning area with this.
   */
  learning_area_id: string | null;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const SUBJECT_COLS = `id, tenant_id, code, name, education_level, min_form_level, max_form_level, is_core,
  learning_area_id, active, archived_at, created_at, updated_at`;

type SubjectRow = {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  education_level: EducationLevel | null;
  min_form_level: number | null;
  max_form_level: number | null;
  is_core: boolean;
  learning_area_id: string | null;
  active: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

function mapSubject(row: SubjectRow): PublicSubject {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    name: row.name,
    education_level: row.education_level,
    min_form_level: row.min_form_level,
    max_form_level: row.max_form_level,
    is_core: row.is_core,
    learning_area_id: row.learning_area_id,
    active: row.active,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

/**
 * A subject's year range: each bound 1-12, the lower not above the upper, and both inside the level's own years when a
 * level is given (Form 1-4 for secondary, Grade 7-9 for junior secondary...). Same rule as subjects_level_year_chk (101).
 */
export function assertSubjectYearRange(
  education_level: EducationLevel | null,
  min_form_level: number | null,
  max_form_level: number | null,
): void {
  for (const [field, value] of [["min_form_level", min_form_level], ["max_form_level", max_form_level]] as const) {
    if (value != null && (value < 1 || value > 12)) throw validationError(`${field} must be between 1 and 12`);
  }
  if (min_form_level != null && max_form_level != null && min_form_level > max_form_level) {
    throw validationError("min_form_level must not be above max_form_level");
  }
  if (education_level == null) return;
  const band = LEVEL_YEAR[education_level];
  for (const [field, value] of [["min_form_level", min_form_level], ["max_form_level", max_form_level]] as const) {
    if (value != null && (value < band.min || value > band.max)) {
      throw validationError(`${field} must be ${yearsPhrase(band)} for ${education_level}`);
    }
  }
}

function subjectWriteError(err: unknown): never {
  const c = (err as { code?: string }).code;
  if (c === "23505") throw conflict("A subject with this code already exists");
  // The CHECKs repeat assertSubjectYearRange; never forward a raw constraint text.
  if (c === "23514") throw validationError("The subject's level and years do not fit together");
  throw err;
}

export async function createSubject(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    code: string;
    name: string;
    education_level?: EducationLevel | null;
    min_form_level?: number | null;
    max_form_level?: number | null;
    is_core?: boolean;
    ip?: string | null;
  },
): Promise<PublicSubject> {
  const code = trimRequired(input.code, "code", 32);
  const name = trimRequired(input.name, "name", 120);
  const level = input.education_level ?? null;
  const min = input.min_form_level ?? null;
  const max = input.max_form_level ?? null;
  assertSubjectYearRange(level, min, max);
  try {
    const res = await tx.query<SubjectRow>(
      `INSERT INTO subjects (tenant_id, code, name, education_level, min_form_level, max_form_level, is_core, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${SUBJECT_COLS}`,
      [input.tenantId, code, name, level, min, max, input.is_core ?? true, input.actorUserId],
    );
    const row = res.rows[0]!;
    await recordSecurityEvent(tx, {
      eventType: "academics.subject.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { subjectId: row.id, code: row.code },
      ip: input.ip,
    });
    return mapSubject(row);
  } catch (err) {
    subjectWriteError(err);
  }
}

/**
 * OD-2 subject read scope: the subjects a teacher meets in the classes they may read, that is the subjects of the ACTIVE teaching
 * assignments and the ACTIVE timetable slots of `classIds`. A teacher with no academics read could otherwise never name a
 * timetable period or a "subjects you teach" list (both carry only subject ids). Read only: no write route uses it.
 */
export async function subjectIdsInClasses(tx: Tx, input: { tenantId: string; classIds: string[] }): Promise<string[]> {
  if (input.classIds.length === 0) return [];
  const res = await tx.query<{ subject_id: string }>(
    `SELECT subject_id FROM teaching_assignments
      WHERE tenant_id = $1 AND active = true AND class_id = ANY($2::uuid[])
     UNION
     SELECT subject_id FROM timetable_slots
      WHERE tenant_id = $1 AND active = true AND class_id = ANY($2::uuid[])`,
    [input.tenantId, input.classIds],
  );
  return res.rows.map((r) => r.subject_id);
}

export async function listSubjects(
  tx: Tx,
  input: { tenantId: string; active?: boolean | null; page: PageInput; scopeSubjectIds?: string[] | null },
): Promise<Page<PublicSubject>> {
  if (input.scopeSubjectIds !== undefined && input.scopeSubjectIds !== null && input.scopeSubjectIds.length === 0) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  const clauses = ["tenant_id = $1"];
  const params: unknown[] = [input.tenantId];
  if (input.active === true || input.active === false) {
    params.push(input.active);
    clauses.push(`active = $${params.length}`);
  }
  if (input.scopeSubjectIds != null) {
    params.push(input.scopeSubjectIds);
    clauses.push(`id = ANY($${params.length}::uuid[])`);
  }
  const res = await pageQuery<SubjectRow>(
    tx,
    `SELECT ${SUBJECT_COLS}
       FROM subjects WHERE ${clauses.join(" AND ")}`,
    params,
    { name: "subjects", expr: "lower(q.name)", type: "text", dir: "asc" },
    input.page,
  );
  return { page: res.page, items: res.rows.map(mapSubject) };
}

export async function getSubjectById(
  tx: Tx,
  input: { tenantId: string; subjectId: string },
): Promise<PublicSubject> {
  const res = await tx.query<SubjectRow>(
    `SELECT ${SUBJECT_COLS}
     FROM subjects WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.subjectId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Subject not found");
  return mapSubject(row);
}

/**
 * Partial update of a subject: code, name, level, year range, core flag. A field left out keeps its value; null clears
 * a nullable one. The row is locked first so two concurrent updates cannot each read the same state and the later one
 * silently drop the earlier one's fields (same pattern as the learner PATCH, P3-AUDIT-012).
 */
export async function updateSubject(
  tx: Tx,
  input: {
    tenantId: string;
    subjectId: string;
    actorUserId: string;
    code?: string;
    name?: string;
    education_level?: EducationLevel | null;
    min_form_level?: number | null;
    max_form_level?: number | null;
    is_core?: boolean;
    ip?: string | null;
  },
): Promise<PublicSubject> {
  await tx.query(`SELECT 1 FROM subjects WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.subjectId]);
  const current = await getSubjectById(tx, input);
  if (!current.active) throw validationError("Archived subjects cannot be updated");
  const next = {
    code: input.code !== undefined ? trimRequired(input.code, "code", 32) : current.code,
    name: input.name !== undefined ? trimRequired(input.name, "name", 120) : current.name,
    education_level: input.education_level !== undefined ? input.education_level : current.education_level,
    min_form_level: input.min_form_level !== undefined ? input.min_form_level : current.min_form_level,
    max_form_level: input.max_form_level !== undefined ? input.max_form_level : current.max_form_level,
    is_core: input.is_core !== undefined ? input.is_core : current.is_core,
  };
  assertSubjectYearRange(next.education_level, next.min_form_level, next.max_form_level);
  const changed = (Object.keys(next) as Array<keyof typeof next>).filter((k) => next[k] !== current[k]);
  if (changed.length === 0) return current;
  try {
    const res = await tx.query<SubjectRow>(
      `UPDATE subjects
          SET code = $3, name = $4, education_level = $5, min_form_level = $6, max_form_level = $7, is_core = $8,
              updated_at = now()
        WHERE tenant_id = $1 AND id = $2 AND active = true
        RETURNING ${SUBJECT_COLS}`,
      [
        input.tenantId,
        input.subjectId,
        next.code,
        next.name,
        next.education_level,
        next.min_form_level,
        next.max_form_level,
        next.is_core,
      ],
    );
    const row = res.rows[0];
    if (!row) throw notFound("Subject not found");
    await recordSecurityEvent(tx, {
      eventType: "academics.subject.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { subjectId: row.id, fields: changed },
      ip: input.ip,
    });
    return mapSubject(row);
  } catch (err) {
    subjectWriteError(err);
  }
}

/** A subject that is no longer taught cannot be given new teachers or timetable periods. */
function assertSubjectActive(subject: PublicSubject): void {
  if (!subject.active) throw validationError("This subject is archived, so it cannot be taught or timetabled any more");
}

/**
 * Archive a subject: it stops being taught. In the same transaction its active teaching assignments (in every class) and its active
 * timetable periods end, so it leaves the teachers' lists and the class timetables from the next publication. Exams, marks, homework,
 * materials, report cards, the staff member's subject list and every other record are KEPT, and they keep showing the subject's name.
 * The subject's code stays taken (the unique index covers archived rows), and it cannot be edited or given new teachers or periods.
 * There is no restore. 400 when it is already archived.
 */
export async function archiveSubject(
  tx: Tx,
  input: { tenantId: string; subjectId: string; actorUserId: string; ip?: string | null },
): Promise<PublicSubject> {
  await tx.query(`SELECT 1 FROM subjects WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.subjectId]);
  const current = await getSubjectById(tx, input);
  if (!current.active) throw validationError("Subject is already archived");
  const endedAssignments = await tx.query<{ id: string }>(
    `UPDATE teaching_assignments SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND subject_id = $2 AND active = true
      RETURNING id`,
    [input.tenantId, input.subjectId],
  );
  const endedSlots = await tx.query<{ id: string }>(
    `UPDATE timetable_slots SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND subject_id = $2 AND active = true
      RETURNING id`,
    [input.tenantId, input.subjectId],
  );
  const res = await tx.query<SubjectRow>(
    `UPDATE subjects SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = true
      RETURNING ${SUBJECT_COLS}`,
    [input.tenantId, input.subjectId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Subject not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.subject.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      subjectId: row.id,
      code: row.code,
      endedTeachingAssignmentIds: endedAssignments.rows.map((r) => r.id),
      endedTimetableSlotIds: endedSlots.rows.map((r) => r.id),
    },
    ip: input.ip,
  });
  return mapSubject(row);
}

// ── Classes ─────────────────────────────────────────────────────────────────

export type EducationLevel =
  | "playgroup"
  | "pre_primary"
  | "primary"
  | "junior_secondary"
  | "senior_school"
  | "secondary";
export type Pathway = "stem" | "social_sciences" | "arts_sports";

const LEVEL_YEAR: Record<EducationLevel, { min: number; max: number }> = {
  playgroup: { min: 1, max: 1 },
  pre_primary: { min: 1, max: 2 },
  primary: { min: 1, max: 6 },
  junior_secondary: { min: 7, max: 9 },
  senior_school: { min: 10, max: 12 },
  secondary: { min: 1, max: 4 },
};

/** The years a level takes, worded for an error: "between 1 and 2", or just "1" for a single-year level (Playgroup). */
function yearsPhrase(band: { min: number; max: number }): string {
  return band.min === band.max ? String(band.min) : `between ${band.min} and ${band.max}`;
}

export function assertEducationLevelYear(
  education_level: EducationLevel | null | undefined,
  form_level: number | null | undefined,
  pathway: Pathway | null | undefined,
): void {
  if (pathway != null && education_level !== "senior_school") {
    throw validationError("pathway is only valid for senior_school");
  }
  if (education_level == null || form_level == null) return;
  const band = LEVEL_YEAR[education_level];
  if (form_level < band.min || form_level > band.max) {
    throw validationError(`form_level must be ${yearsPhrase(band)} for ${education_level}`);
  }
}

export interface PublicClass {
  id: string;
  tenantId: string;
  academic_year_id: string;
  name: string;
  form_level: number | null;
  education_level: EducationLevel | null;
  pathway: Pathway | null;
  stream: string | null;
  class_teacher_staff_id: string | null;
  /** Where the class usually meets (migration 101). */
  room: string | null;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const CLASS_COLS = `id, tenant_id, academic_year_id, name, form_level, education_level, pathway, stream,
  class_teacher_staff_id, room, active, archived_at, created_at, updated_at`;

function mapClass(row: {
  id: string;
  tenant_id: string;
  academic_year_id: string;
  name: string;
  form_level: number | null;
  education_level: EducationLevel | null;
  pathway: Pathway | null;
  stream: string | null;
  class_teacher_staff_id: string | null;
  room: string | null;
  active: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): PublicClass {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    academic_year_id: row.academic_year_id,
    name: row.name,
    form_level: row.form_level,
    education_level: row.education_level,
    pathway: row.pathway,
    stream: row.stream,
    class_teacher_staff_id: row.class_teacher_staff_id,
    room: row.room,
    active: row.active,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

/** Optional free text: blank or null is "none", otherwise 1..max characters after trimming. */
function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  return value === undefined || value === null || value.trim() === "" ? null : trimRequired(value, field, max);
}

async function assertActiveStaff(tx: Tx, tenantId: string, staffId: string, field: string): Promise<void> {
  const staff = await tx.query(
    `SELECT id FROM staff_members
     WHERE tenant_id = $1 AND id = $2 AND active = true`,
    [tenantId, staffId],
  );
  if (staff.rowCount === 0) {
    throw validationError(`${field} must be an active staff member in this school`);
  }
}

function classWriteError(err: unknown): never {
  const c = (err as { code?: string }).code;
  if (c === "23505") throw conflict("A class with this name already exists for the year");
  if (c === "23503") throw validationError("Referenced year or staff member is invalid for this school");
  // The CHECKs repeat the checks above; never forward a raw constraint text.
  if (c === "23514") throw validationError("The class's level, year and pathway do not fit together");
  throw err;
}

export async function createClass(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    academic_year_id: string;
    name: string;
    form_level?: number | null;
    education_level?: EducationLevel | null;
    pathway?: Pathway | null;
    stream?: string | null;
    class_teacher_staff_id?: string | null;
    room?: string | null;
    ip?: string | null;
  },
): Promise<PublicClass> {
  const name = trimRequired(input.name, "name", 64);
  const stream = optionalText(input.stream, "stream", 32);
  const room = optionalText(input.room, "room", 64);
  if (input.form_level != null && (input.form_level < 1 || input.form_level > 12)) {
    throw validationError("form_level must be between 1 and 12");
  }
  assertEducationLevelYear(input.education_level ?? null, input.form_level ?? null, input.pathway ?? null);
  await getAcademicYearById(tx, {
    tenantId: input.tenantId,
    academicYearId: input.academic_year_id,
  });
  if (input.class_teacher_staff_id) {
    await assertActiveStaff(tx, input.tenantId, input.class_teacher_staff_id, "class_teacher_staff_id");
  }
  try {
    const res = await tx.query(
      `INSERT INTO classes
         (tenant_id, academic_year_id, name, form_level, education_level, pathway, stream, class_teacher_staff_id, room,
          created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${CLASS_COLS}`,
      [
        input.tenantId,
        input.academic_year_id,
        name,
        input.form_level ?? null,
        input.education_level ?? null,
        input.pathway ?? null,
        stream,
        input.class_teacher_staff_id ?? null,
        room,
        input.actorUserId,
      ],
    );
    const row = res.rows[0] as Parameters<typeof mapClass>[0];
    await recordSecurityEvent(tx, {
      eventType: "academics.class.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { classId: row.id, academicYearId: row.academic_year_id, name: row.name },
      ip: input.ip,
    });
    return mapClass(row);
  } catch (err) {
    classWriteError(err);
  }
}

/**
 * Partial update of a class: name, level and year, pathway, stream, room, and its class teacher (null takes the teacher
 * off). The academic year is fixed: a class's memberships, assessments and registers belong to that year. A field left
 * out keeps its value; the level, year and pathway rule is checked on the merged result. The row is locked first
 * (P3-AUDIT-012 pattern). An archived class cannot be changed.
 */
export async function updateClass(
  tx: Tx,
  input: {
    tenantId: string;
    classId: string;
    actorUserId: string;
    name?: string;
    form_level?: number | null;
    education_level?: EducationLevel | null;
    pathway?: Pathway | null;
    stream?: string | null;
    class_teacher_staff_id?: string | null;
    room?: string | null;
    ip?: string | null;
  },
): Promise<PublicClass> {
  await tx.query(`SELECT 1 FROM classes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.classId]);
  const current = await getClassById(tx, input);
  if (!current.active) throw validationError("Archived classes cannot be updated");
  const next = {
    name: input.name !== undefined ? trimRequired(input.name, "name", 64) : current.name,
    form_level: input.form_level !== undefined ? input.form_level : current.form_level,
    education_level: input.education_level !== undefined ? input.education_level : current.education_level,
    pathway: input.pathway !== undefined ? input.pathway : current.pathway,
    stream: input.stream !== undefined ? optionalText(input.stream, "stream", 32) : current.stream,
    class_teacher_staff_id:
      input.class_teacher_staff_id !== undefined ? input.class_teacher_staff_id : current.class_teacher_staff_id,
    room: input.room !== undefined ? optionalText(input.room, "room", 64) : current.room,
  };
  if (next.form_level != null && (next.form_level < 1 || next.form_level > 12)) {
    throw validationError("form_level must be between 1 and 12");
  }
  assertEducationLevelYear(next.education_level, next.form_level, next.pathway);
  // A new class teacher must be an active staff member. The one the class already has is not re-checked, so a form
  // that sends every field back unchanged still saves after that teacher was archived.
  if (next.class_teacher_staff_id !== null && next.class_teacher_staff_id !== current.class_teacher_staff_id) {
    await assertActiveStaff(tx, input.tenantId, next.class_teacher_staff_id, "class_teacher_staff_id");
  }
  const changed = (Object.keys(next) as Array<keyof typeof next>).filter((k) => next[k] !== current[k]);
  if (changed.length === 0) return current;
  try {
    const res = await tx.query(
      `UPDATE classes
          SET name = $3, form_level = $4, education_level = $5, pathway = $6, stream = $7,
              class_teacher_staff_id = $8, room = $9, updated_at = now()
        WHERE tenant_id = $1 AND id = $2 AND active = true
        RETURNING ${CLASS_COLS}`,
      [
        input.tenantId,
        input.classId,
        next.name,
        next.form_level,
        next.education_level,
        next.pathway,
        next.stream,
        next.class_teacher_staff_id,
        next.room,
      ],
    );
    const row = res.rows[0] as Parameters<typeof mapClass>[0] | undefined;
    if (!row) throw notFound("Class not found");
    await recordSecurityEvent(tx, {
      eventType: "academics.class.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        classId: row.id,
        fields: changed,
        ...(changed.includes("class_teacher_staff_id")
          ? { fromClassTeacherStaffId: current.class_teacher_staff_id, toClassTeacherStaffId: row.class_teacher_staff_id }
          : {}),
      },
      ip: input.ip,
    });
    return mapClass(row);
  } catch (err) {
    classWriteError(err);
  }
}

/**
 * Archive a class: it stops running. Refused (409) while an ACTIVE learner is still in it, so nobody is left without a
 * class by accident: move or take them out first. In the same transaction its active teaching assignments end (so the
 * class leaves teachers' lists, as it already does for its class teacher, OD-2) and any membership still open for an
 * ARCHIVED learner (left behind before finding 8 was fixed) is ended. Timetable slots and history are kept. `restoreClass`
 * below brings the class itself back.
 */
export async function archiveClass(
  tx: Tx,
  input: { tenantId: string; classId: string; actorUserId: string; ip?: string | null },
): Promise<PublicClass> {
  await tx.query(`SELECT 1 FROM classes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.classId]);
  const current = await getClassById(tx, input);
  if (!current.active) throw validationError("Class is already archived");
  const learners = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM class_memberships m
       JOIN learners l ON l.tenant_id = m.tenant_id AND l.id = m.learner_id
      WHERE m.tenant_id = $1 AND m.class_id = $2 AND m.active = true AND l.active = true`,
    [input.tenantId, input.classId],
  );
  const n = learners.rows[0]?.n ?? 0;
  if (n > 0) {
    throw conflict(`The class still has ${n} learner${n === 1 ? "" : "s"}. Move them to another class first.`);
  }
  const endedMemberships = await tx.query<{ id: string }>(
    `UPDATE class_memberships SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND class_id = $2 AND active = true
      RETURNING id`,
    [input.tenantId, input.classId],
  );
  const endedAssignments = await tx.query<{ id: string }>(
    `UPDATE teaching_assignments SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND class_id = $2 AND active = true
      RETURNING id`,
    [input.tenantId, input.classId],
  );
  const res = await tx.query(
    `UPDATE classes SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = true
      RETURNING ${CLASS_COLS}`,
    [input.tenantId, input.classId],
  );
  const row = res.rows[0] as Parameters<typeof mapClass>[0] | undefined;
  if (!row) throw notFound("Class not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.class.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      classId: row.id,
      endedTeachingAssignmentIds: endedAssignments.rows.map((r) => r.id),
      endedArchivedLearnerMembershipIds: endedMemberships.rows.map((r) => r.id),
    },
    ip: input.ip,
  });
  return mapClass(row);
}

/**
 * Restore an archived class: it runs again and shows in the class lists. Only the class row comes back. What archiving ended
 * stays ended: the teaching assignments (teachers are given the class again on the Teachers screen) and the learner memberships
 * (learners are placed in it again). Timetable periods and every record kept at archive time are still there. The class name
 * cannot clash with another class, because the unique name index covers archived rows too. 400 when it is not archived.
 */
export async function restoreClass(
  tx: Tx,
  input: { tenantId: string; classId: string; actorUserId: string; ip?: string | null },
): Promise<PublicClass> {
  await tx.query(`SELECT 1 FROM classes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.classId]);
  const current = await getClassById(tx, input);
  if (current.active) throw validationError("Class is not archived");
  const res = await tx.query(
    `UPDATE classes SET active = true, archived_at = NULL, updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = false
      RETURNING ${CLASS_COLS}`,
    [input.tenantId, input.classId],
  );
  const row = res.rows[0] as Parameters<typeof mapClass>[0] | undefined;
  if (!row) throw notFound("Class not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.class.restored",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { classId: row.id },
    ip: input.ip,
  });
  return mapClass(row);
}

export async function listClasses(
  tx: Tx,
  input: {
    tenantId: string;
    academicYearId?: string;
    active?: boolean | null;
    page: PageInput;
    /** OD-2: null = every class; otherwise only these class ids. */
    scopeClassIds?: string[] | null;
  },
): Promise<Page<PublicClass>> {
  if (input.scopeClassIds !== undefined && input.scopeClassIds !== null && input.scopeClassIds.length === 0) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  const clauses = ["tenant_id = $1"];
  const params: unknown[] = [input.tenantId];
  if (input.academicYearId) {
    params.push(input.academicYearId);
    clauses.push(`academic_year_id = $${params.length}`);
  }
  if (input.active === true || input.active === false) {
    params.push(input.active);
    clauses.push(`active = $${params.length}`);
  }
  if (input.scopeClassIds != null) {
    params.push(input.scopeClassIds);
    clauses.push(`id = ANY($${params.length}::uuid[])`);
  }
  const res = await pageQuery<Parameters<typeof mapClass>[0]>(
    tx,
    `SELECT ${CLASS_COLS}
     FROM classes WHERE ${clauses.join(" AND ")}`,
    params,
    { name: "classes", expr: "lower(q.name)", type: "text", dir: "asc" },
    input.page,
  );
  return { items: res.rows.map(mapClass), page: res.page };
}

export async function getClassById(
  tx: Tx,
  input: { tenantId: string; classId: string },
): Promise<PublicClass> {
  const res = await tx.query(
    `SELECT ${CLASS_COLS}
     FROM classes WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.classId],
  );
  const row = res.rows[0] as Parameters<typeof mapClass>[0] | undefined;
  if (!row) throw notFound("Class not found");
  return mapClass(row);
}

/** OD-2: class in scope, or null when missing / outside teacher class scope. */
export async function findClassInScope(
  tx: Tx,
  input: { tenantId: string; classId: string; scopeClassIds: string[] | null },
): Promise<PublicClass | null> {
  if (input.scopeClassIds !== null && !input.scopeClassIds.includes(input.classId)) return null;
  try {
    return await getClassById(tx, { tenantId: input.tenantId, classId: input.classId });
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 404) return null;
    throw err;
  }
}

// ── Class memberships ───────────────────────────────────────────────────────

export interface PublicClassMembership {
  id: string;
  tenantId: string;
  learner_id: string;
  class_id: string;
  academic_year_id: string;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapMembership(row: {
  id: string;
  tenant_id: string;
  learner_id: string;
  class_id: string;
  academic_year_id: string;
  active: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): PublicClassMembership {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    learner_id: row.learner_id,
    class_id: row.class_id,
    academic_year_id: row.academic_year_id,
    active: row.active,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

export async function assignLearnerToClass(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    learner_id: string;
    class_id: string;
    ip?: string | null;
  },
): Promise<PublicClassMembership> {
  const cls = await getClassById(tx, { tenantId: input.tenantId, classId: input.class_id });
  if (!cls.active) throw validationError("Cannot assign learners to an archived class");
  try {
    const res = await tx.query(
      `INSERT INTO class_memberships
         (tenant_id, learner_id, class_id, academic_year_id, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, tenant_id, learner_id, class_id, academic_year_id, active, archived_at,
                 created_at, updated_at`,
      [input.tenantId, input.learner_id, input.class_id, cls.academic_year_id, input.actorUserId],
    );
    const row = res.rows[0] as Parameters<typeof mapMembership>[0];
    await recordSecurityEvent(tx, {
      eventType: "academics.membership.assigned",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        membershipId: row.id,
        learnerId: row.learner_id,
        classId: row.class_id,
        academicYearId: row.academic_year_id,
      },
      ip: input.ip,
    });
    return mapMembership(row);
  } catch (err) {
    const c = (err as { code?: string }).code;
    if (c === "23505") {
      throw conflict("Learner already has an active class membership for this academic year");
    }
    if (c === "23514") {
      // Review A9-10: forward only the guard's own known messages, never a raw CHECK constraint text.
      const message = (err as Error).message ?? "";
      if (message === "class membership academic year must match the class year" || message === "cannot assign an inactive learner to a class") {
        throw validationError(message);
      }
      throw validationError("Class membership rejected");
    }
    if (c === "23503") {
      throw validationError("Learner or class must belong to this school");
    }
    throw err;
  }
}

export async function listClassMemberships(
  tx: Tx,
  input: {
    tenantId: string;
    classId?: string;
    learnerId?: string;
    active?: boolean | null;
    page: PageInput;
    scopeClassIds?: string[] | null;
  },
): Promise<Page<PublicClassMembership>> {
  if (input.scopeClassIds !== undefined && input.scopeClassIds !== null && input.scopeClassIds.length === 0) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  if (input.classId && input.scopeClassIds != null && !input.scopeClassIds.includes(input.classId)) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  const clauses = ["tenant_id = $1"];
  const params: unknown[] = [input.tenantId];
  if (input.classId) {
    params.push(input.classId);
    clauses.push(`class_id = $${params.length}`);
  } else if (input.scopeClassIds != null) {
    params.push(input.scopeClassIds);
    clauses.push(`class_id = ANY($${params.length}::uuid[])`);
  }
  if (input.learnerId) {
    params.push(input.learnerId);
    clauses.push(`learner_id = $${params.length}`);
  }
  if (input.active === true || input.active === false) {
    params.push(input.active);
    clauses.push(`active = $${params.length}`);
  }
  const res = await pageQuery<Parameters<typeof mapMembership>[0]>(
    tx,
    `SELECT id, tenant_id, learner_id, class_id, academic_year_id, active, archived_at,
            created_at, updated_at
     FROM class_memberships WHERE ${clauses.join(" AND ")}`,
    params,
    { name: "class_memberships", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  return { items: res.rows.map(mapMembership), page: res.page };
}

/** A9-6: replays read the created or archived membership by id. */
export async function getClassMembershipById(
  tx: Tx,
  input: { tenantId: string; membershipId: string },
): Promise<PublicClassMembership | null> {
  const res = await tx.query(
    `SELECT id, tenant_id, learner_id, class_id, academic_year_id, active, archived_at, created_at, updated_at
       FROM class_memberships WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.membershipId],
  );
  const row = res.rows[0] as Parameters<typeof mapMembership>[0] | undefined;
  return row ? mapMembership(row) : null;
}

export async function archiveClassMembership(
  tx: Tx,
  input: { tenantId: string; membershipId: string; actorUserId: string; ip?: string | null },
): Promise<PublicClassMembership> {
  const res = await tx.query(
    `UPDATE class_memberships
     SET active = false, archived_at = now(), updated_at = now()
     WHERE tenant_id = $1 AND id = $2 AND active = true
     RETURNING id, tenant_id, learner_id, class_id, academic_year_id, active, archived_at,
               created_at, updated_at`,
    [input.tenantId, input.membershipId],
  );
  const row = res.rows[0] as Parameters<typeof mapMembership>[0] | undefined;
  if (!row) throw notFound("Class membership not found or already archived");
  await recordSecurityEvent(tx, {
    eventType: "academics.membership.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { membershipId: row.id, learnerId: row.learner_id, classId: row.class_id },
    ip: input.ip,
  });
  return mapMembership(row);
}

// ── Teaching assignments ────────────────────────────────────────────────────

export interface PublicTeachingAssignment {
  id: string;
  tenantId: string;
  staff_member_id: string;
  class_id: string;
  subject_id: string;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapAssignment(row: {
  id: string;
  tenant_id: string;
  staff_member_id: string;
  class_id: string;
  subject_id: string;
  active: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): PublicTeachingAssignment {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    staff_member_id: row.staff_member_id,
    class_id: row.class_id,
    subject_id: row.subject_id,
    active: row.active,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

export async function createTeachingAssignment(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    staff_member_id: string;
    class_id: string;
    subject_id: string;
    ip?: string | null;
  },
): Promise<PublicTeachingAssignment> {
  await getClassById(tx, { tenantId: input.tenantId, classId: input.class_id });
  assertSubjectActive(await getSubjectById(tx, { tenantId: input.tenantId, subjectId: input.subject_id }));
  const staff = await tx.query(
    `SELECT id FROM staff_members WHERE tenant_id = $1 AND id = $2 AND active = true`,
    [input.tenantId, input.staff_member_id],
  );
  if (staff.rowCount === 0) {
    throw validationError("staff_member_id must be an active staff member in this school");
  }
  try {
    const res = await tx.query(
      `INSERT INTO teaching_assignments
         (tenant_id, staff_member_id, class_id, subject_id, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, tenant_id, staff_member_id, class_id, subject_id, active, archived_at,
                 created_at, updated_at`,
      [
        input.tenantId,
        input.staff_member_id,
        input.class_id,
        input.subject_id,
        input.actorUserId,
      ],
    );
    const row = res.rows[0] as Parameters<typeof mapAssignment>[0];
    await recordSecurityEvent(tx, {
      eventType: "academics.teaching_assignment.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        assignmentId: row.id,
        staffMemberId: row.staff_member_id,
        classId: row.class_id,
        subjectId: row.subject_id,
      },
      ip: input.ip,
    });
    return mapAssignment(row);
  } catch (err) {
    const c = (err as { code?: string }).code;
    if (c === "23505") {
      throw conflict("An active teaching assignment already exists for this class and subject");
    }
    if (c === "23503") throw validationError("Referenced staff, class or subject is invalid");
    throw err;
  }
}

export async function listTeachingAssignments(
  tx: Tx,
  input: {
    tenantId: string;
    classId?: string;
    staffMemberId?: string;
    active?: boolean | null;
    page: PageInput;
    scopeClassIds?: string[] | null;
  },
): Promise<Page<PublicTeachingAssignment>> {
  if (input.scopeClassIds !== undefined && input.scopeClassIds !== null && input.scopeClassIds.length === 0) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  if (input.classId && input.scopeClassIds != null && !input.scopeClassIds.includes(input.classId)) {
    return { items: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  const clauses = ["tenant_id = $1"];
  const params: unknown[] = [input.tenantId];
  if (input.classId) {
    params.push(input.classId);
    clauses.push(`class_id = $${params.length}`);
  } else if (input.scopeClassIds != null) {
    params.push(input.scopeClassIds);
    clauses.push(`class_id = ANY($${params.length}::uuid[])`);
  }
  if (input.staffMemberId) {
    params.push(input.staffMemberId);
    clauses.push(`staff_member_id = $${params.length}`);
  }
  if (input.active === true || input.active === false) {
    params.push(input.active);
    clauses.push(`active = $${params.length}`);
  }
  const res = await pageQuery<Parameters<typeof mapAssignment>[0]>(
    tx,
    `SELECT id, tenant_id, staff_member_id, class_id, subject_id, active, archived_at,
            created_at, updated_at
     FROM teaching_assignments WHERE ${clauses.join(" AND ")}`,
    params,
    { name: "teaching_assignments", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  return { items: res.rows.map(mapAssignment), page: res.page };
}

export async function getTeachingAssignmentById(
  tx: Tx,
  input: { tenantId: string; assignmentId: string },
): Promise<PublicTeachingAssignment | null> {
  const res = await tx.query(
    `SELECT id, tenant_id, staff_member_id, class_id, subject_id, active, archived_at, created_at, updated_at
       FROM teaching_assignments WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.assignmentId],
  );
  const row = res.rows[0] as Parameters<typeof mapAssignment>[0] | undefined;
  return row ? mapAssignment(row) : null;
}

/**
 * Give a class's subject another teacher. The assignment keeps its id (and its timetable slots keep their link); only
 * the active assignment can be changed. Sending the teacher it already has changes nothing.
 */
export async function updateTeachingAssignment(
  tx: Tx,
  input: { tenantId: string; assignmentId: string; actorUserId: string; staff_member_id: string; ip?: string | null },
): Promise<PublicTeachingAssignment> {
  await tx.query(`SELECT 1 FROM teaching_assignments WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [
    input.tenantId,
    input.assignmentId,
  ]);
  const current = await getTeachingAssignmentById(tx, input);
  if (!current) throw notFound("Teaching assignment not found");
  if (!current.active) throw validationError("Archived teaching assignments cannot be changed; create a new one");
  if (current.staff_member_id === input.staff_member_id) return current;
  await assertActiveStaff(tx, input.tenantId, input.staff_member_id, "staff_member_id");
  const res = await tx.query(
    `UPDATE teaching_assignments SET staff_member_id = $3, updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = true
      RETURNING id, tenant_id, staff_member_id, class_id, subject_id, active, archived_at, created_at, updated_at`,
    [input.tenantId, input.assignmentId, input.staff_member_id],
  );
  const row = res.rows[0] as Parameters<typeof mapAssignment>[0] | undefined;
  if (!row) throw notFound("Teaching assignment not found");
  await recordSecurityEvent(tx, {
    eventType: "academics.teaching_assignment.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      assignmentId: row.id,
      classId: row.class_id,
      subjectId: row.subject_id,
      fromStaffMemberId: current.staff_member_id,
      toStaffMemberId: row.staff_member_id,
    },
    ip: input.ip,
  });
  return mapAssignment(row);
}

/**
 * End a teaching assignment: the subject has no teacher in that class until a new assignment is made (which the
 * partial unique index allows straight away). Marks, timetable slots and history are kept.
 */
export async function archiveTeachingAssignment(
  tx: Tx,
  input: { tenantId: string; assignmentId: string; actorUserId: string; ip?: string | null },
): Promise<PublicTeachingAssignment> {
  const res = await tx.query(
    `UPDATE teaching_assignments SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = true
      RETURNING id, tenant_id, staff_member_id, class_id, subject_id, active, archived_at, created_at, updated_at`,
    [input.tenantId, input.assignmentId],
  );
  const row = res.rows[0] as Parameters<typeof mapAssignment>[0] | undefined;
  if (!row) {
    const existing = await getTeachingAssignmentById(tx, input);
    if (!existing) throw notFound("Teaching assignment not found");
    throw validationError("Teaching assignment is already archived");
  }
  await recordSecurityEvent(tx, {
    eventType: "academics.teaching_assignment.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { assignmentId: row.id, staffMemberId: row.staff_member_id, classId: row.class_id, subjectId: row.subject_id },
    ip: input.ip,
  });
  return mapAssignment(row);
}

/**
 * OD-2 read scope: classes the user may read as a teacher. Same rule as userMayTeachClass: an active
 * staff row linked to the user that holds an active teaching assignment for the class, or is the
 * class teacher of an active class. Empty when the user teaches nothing.
 */
export async function teacherClassIds(tx: Tx, input: { tenantId: string; userId: string }): Promise<string[]> {
  const res = await tx.query<{ class_id: string }>(
    `SELECT ta.class_id
       FROM staff_members sm
       JOIN teaching_assignments ta ON ta.tenant_id = sm.tenant_id AND ta.staff_member_id = sm.id AND ta.active = true
      WHERE sm.tenant_id = $1 AND sm.user_id = $2 AND sm.active = true
     UNION
     SELECT c.id
       FROM staff_members sm
       JOIN classes c ON c.tenant_id = sm.tenant_id AND c.class_teacher_staff_id = sm.id AND c.active = true
      WHERE sm.tenant_id = $1 AND sm.user_id = $2 AND sm.active = true`,
    [input.tenantId, input.userId],
  );
  return res.rows.map((r) => r.class_id);
}

/** True when the user is linked to an active staff row that teaches the class (any subject) or is class teacher. */
export async function userMayTeachClass(
  tx: Tx,
  input: { tenantId: string; userId: string; classId: string },
): Promise<boolean> {
  const res = await tx.query(
    `SELECT 1
     FROM staff_members sm
     WHERE sm.tenant_id = $1 AND sm.user_id = $2 AND sm.active = true
       AND (
         EXISTS (
           SELECT 1 FROM teaching_assignments ta
           WHERE ta.tenant_id = sm.tenant_id
             AND ta.staff_member_id = sm.id
             AND ta.class_id = $3
             AND ta.active = true
         )
         OR EXISTS (
           SELECT 1 FROM classes c
           WHERE c.tenant_id = sm.tenant_id
             AND c.id = $3
             AND c.class_teacher_staff_id = sm.id
             AND c.active = true
         )
       )
     LIMIT 1`,
    [input.tenantId, input.userId, input.classId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function userMayAssessClassSubject(
  tx: Tx,
  input: { tenantId: string; userId: string; classId: string; subjectId: string },
): Promise<boolean> {
  const res = await tx.query(
    `SELECT 1
     FROM staff_members sm
     JOIN teaching_assignments ta
       ON ta.tenant_id = sm.tenant_id
      AND ta.staff_member_id = sm.id
     WHERE sm.tenant_id = $1 AND sm.user_id = $2 AND sm.active = true
       AND ta.class_id = $3 AND ta.subject_id = $4 AND ta.active = true
     LIMIT 1`,
    [input.tenantId, input.userId, input.classId, input.subjectId],
  );
  return (res.rowCount ?? 0) > 0;
}

// ── Timetable ───────────────────────────────────────────────────────────────

export interface PublicTimetableSlot {
  id: string;
  tenantId: string;
  class_id: string;
  subject_id: string;
  teaching_assignment_id: string | null;
  day_of_week: number;
  starts_at: string;
  ends_at: string;
  room: string | null;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapSlot(row: {
  id: string;
  tenant_id: string;
  class_id: string;
  subject_id: string;
  teaching_assignment_id: string | null;
  day_of_week: number;
  starts_at: string;
  ends_at: string;
  room: string | null;
  active: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): PublicTimetableSlot {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    class_id: row.class_id,
    subject_id: row.subject_id,
    teaching_assignment_id: row.teaching_assignment_id,
    day_of_week: row.day_of_week,
    starts_at: String(row.starts_at).slice(0, 8),
    ends_at: String(row.ends_at).slice(0, 8),
    room: row.room,
    active: row.active,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at),
    updated_at: isoStamp(row.updated_at),
  };
}

export async function createTimetableSlot(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    class_id: string;
    subject_id: string;
    teaching_assignment_id?: string | null;
    day_of_week: number;
    starts_at: string;
    ends_at: string;
    room?: string | null;
    ip?: string | null;
  },
): Promise<PublicTimetableSlot> {
  if (input.day_of_week < 1 || input.day_of_week > 7) {
    throw validationError("day_of_week must be 1 (Monday) through 7 (Sunday)");
  }
  if (input.ends_at <= input.starts_at) {
    throw validationError("ends_at must be after starts_at");
  }
  await getClassById(tx, { tenantId: input.tenantId, classId: input.class_id });
  assertSubjectActive(await getSubjectById(tx, { tenantId: input.tenantId, subjectId: input.subject_id }));
  if (input.teaching_assignment_id) {
    // Review A9-7: the linked assignment must be the active one for this class and subject.
    const ta = await tx.query(
      `SELECT 1 FROM teaching_assignments
        WHERE tenant_id = $1 AND id = $2 AND class_id = $3 AND subject_id = $4 AND active = true`,
      [input.tenantId, input.teaching_assignment_id, input.class_id, input.subject_id],
    );
    if (ta.rowCount === 0) {
      throw validationError("teaching_assignment_id must be an active assignment for this class and subject");
    }
  }
  // Serialize concurrent slot creations for the same (tenant, class, day) to prevent overlap races.
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtext('timetable:' || $1 || ':' || $2 || ':' || $3))`,
    [input.tenantId, input.class_id, String(input.day_of_week)],
  );
  // Same class + same day: active slots must not overlap in time (approved conflict rule).
  const overlap = await tx.query(
    `SELECT id FROM timetable_slots
      WHERE tenant_id = $1 AND class_id = $2 AND day_of_week = $3 AND active = true
        AND starts_at < $5::time AND ends_at > $4::time
      LIMIT 1`,
    [input.tenantId, input.class_id, input.day_of_week, input.starts_at, input.ends_at],
  );
  if ((overlap.rowCount ?? 0) > 0) {
    throw conflict("Timetable slot overlaps an existing active slot for this class and day");
  }
  const room =
    input.room === undefined || input.room === null || input.room.trim() === ""
      ? null
      : trimRequired(input.room, "room", 64);
  try {
    const res = await tx.query(
      `INSERT INTO timetable_slots
         (tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
          starts_at, ends_at, room, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::time, $7::time, $8, $9)
       RETURNING id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
                 starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
                 archived_at, created_at, updated_at`,
      [
        input.tenantId,
        input.class_id,
        input.subject_id,
        input.teaching_assignment_id ?? null,
        input.day_of_week,
        input.starts_at,
        input.ends_at,
        room,
        input.actorUserId,
      ],
    );
    const row = res.rows[0] as Parameters<typeof mapSlot>[0];
    await recordSecurityEvent(tx, {
      eventType: "academics.timetable.slot_created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { slotId: row.id, classId: row.class_id, dayOfWeek: row.day_of_week },
      ip: input.ip,
    });
    return mapSlot(row);
  } catch (err) {
    const c = (err as { code?: string }).code;
    if (c === "23503") throw validationError("Referenced class, subject or assignment is invalid");
    if (c === "23514") throw validationError("Invalid timetable slot");
    throw err;
  }
}

export async function listTimetableSlots(
  tx: Tx,
  input: {
    tenantId: string;
    classId: string;
    active?: boolean | null;
    page: PageInput;
    scopeClassIds?: string[] | null;
  },
): Promise<Page<PublicTimetableSlot>> {
  if (input.scopeClassIds !== undefined && input.scopeClassIds !== null) {
    if (input.scopeClassIds.length === 0 || !input.scopeClassIds.includes(input.classId)) {
      return { items: [], page: { next_cursor: null, limit: input.page.limit } };
    }
  }
  const clauses = ["tenant_id = $1", "class_id = $2"];
  const params: unknown[] = [input.tenantId, input.classId];
  if (input.active === true || input.active === false) {
    params.push(input.active);
    clauses.push(`active = $${params.length}`);
  }
  const res = await pageQuery<Parameters<typeof mapSlot>[0]>(
    tx,
    `SELECT id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
            starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
            archived_at, created_at, updated_at
     FROM timetable_slots WHERE ${clauses.join(" AND ")}`,
    params,
    // Day 1-7 is one digit and starts_at is HH:MM:SS, so the text key sorts by day, then time.
    { name: "timetable_slots", expr: "(q.day_of_week::text || ' ' || q.starts_at)", type: "text", dir: "asc" },
    input.page,
  );
  return { items: res.rows.map(mapSlot), page: res.page };
}

export async function getTimetableSlotById(
  tx: Tx,
  input: { tenantId: string; slotId: string },
): Promise<PublicTimetableSlot | null> {
  const res = await tx.query(
    `SELECT id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
            starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
            archived_at, created_at, updated_at
       FROM timetable_slots WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.slotId],
  );
  const row = res.rows[0] as Parameters<typeof mapSlot>[0] | undefined;
  return row ? mapSlot(row) : null;
}

function normalizeTime(value: string): string {
  return value.length === 5 ? `${value}:00` : value;
}

export async function updateTimetableSlot(
  tx: Tx,
  input: {
    tenantId: string;
    slotId: string;
    actorUserId: string;
    subject_id?: string;
    teaching_assignment_id?: string | null;
    day_of_week?: number;
    starts_at?: string;
    ends_at?: string;
    room?: string | null;
    ip?: string | null;
  },
): Promise<PublicTimetableSlot> {
  const existingRes = await tx.query(
    `SELECT id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
            starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
            archived_at, created_at, updated_at
       FROM timetable_slots
      WHERE tenant_id = $1 AND id = $2
      FOR UPDATE`,
    [input.tenantId, input.slotId],
  );
  const currentRow = existingRes.rows[0] as Parameters<typeof mapSlot>[0] | undefined;
  if (!currentRow) throw notFound("Timetable slot not found");
  const current = mapSlot(currentRow);
  if (!current.active) throw validationError("Timetable slot is archived");

  const nextSubjectId = input.subject_id ?? current.subject_id;
  const nextDayOfWeek = input.day_of_week ?? current.day_of_week;
  const nextStartsAt = normalizeTime(input.starts_at ?? current.starts_at);
  const nextEndsAt = normalizeTime(input.ends_at ?? current.ends_at);
  const nextRoom =
    input.room === undefined
      ? current.room
      : input.room === null || input.room.trim() === ""
        ? null
        : trimRequired(input.room, "room", 64);
  const nextTeachingAssignmentId =
    input.teaching_assignment_id !== undefined
      ? input.teaching_assignment_id
      : input.subject_id !== undefined && input.subject_id !== current.subject_id
        ? null
        : current.teaching_assignment_id;

  if (nextDayOfWeek < 1 || nextDayOfWeek > 7) {
    throw validationError("day_of_week must be 1 (Monday) through 7 (Sunday)");
  }
  if (nextEndsAt <= nextStartsAt) {
    throw validationError("ends_at must be after starts_at");
  }
  if (input.subject_id !== undefined) {
    assertSubjectActive(await getSubjectById(tx, { tenantId: input.tenantId, subjectId: nextSubjectId }));
  }
  if (nextTeachingAssignmentId) {
    const ta = await tx.query(
      `SELECT 1 FROM teaching_assignments
        WHERE tenant_id = $1 AND id = $2 AND class_id = $3 AND subject_id = $4 AND active = true`,
      [input.tenantId, nextTeachingAssignmentId, current.class_id, nextSubjectId],
    );
    if (ta.rowCount === 0) {
      throw validationError("teaching_assignment_id must be an active assignment for this class and subject");
    }
  }

  // Serialize concurrent slot writes for the target (tenant, class, day) to prevent overlap races.
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtext('timetable:' || $1 || ':' || $2 || ':' || $3))`,
    [input.tenantId, current.class_id, String(nextDayOfWeek)],
  );
  const overlap = await tx.query(
    `SELECT id FROM timetable_slots
      WHERE tenant_id = $1 AND class_id = $2 AND day_of_week = $3 AND active = true
        AND id <> $6
        AND starts_at < $5::time AND ends_at > $4::time
      LIMIT 1`,
    [input.tenantId, current.class_id, nextDayOfWeek, nextStartsAt, nextEndsAt, input.slotId],
  );
  if ((overlap.rowCount ?? 0) > 0) {
    throw conflict("Timetable slot overlaps an existing active slot for this class and day");
  }

  try {
    const res = await tx.query(
      `UPDATE timetable_slots
          SET subject_id = $3,
              teaching_assignment_id = $4,
              day_of_week = $5,
              starts_at = $6::time,
              ends_at = $7::time,
              room = $8,
              updated_at = now()
        WHERE tenant_id = $1 AND id = $2
        RETURNING id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
                  starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
                  archived_at, created_at, updated_at`,
      [
        input.tenantId,
        input.slotId,
        nextSubjectId,
        nextTeachingAssignmentId,
        nextDayOfWeek,
        nextStartsAt,
        nextEndsAt,
        nextRoom,
      ],
    );
    const row = res.rows[0] as Parameters<typeof mapSlot>[0];
    await recordSecurityEvent(tx, {
      eventType: "academics.timetable.slot_updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { slotId: row.id, classId: row.class_id, dayOfWeek: row.day_of_week },
      ip: input.ip,
    });
    return mapSlot(row);
  } catch (err) {
    const c = (err as { code?: string }).code;
    if (c === "23503") throw validationError("Referenced subject or assignment is invalid");
    if (c === "23514") throw validationError("Invalid timetable slot");
    throw err;
  }
}

export async function archiveTimetableSlot(
  tx: Tx,
  input: { tenantId: string; slotId: string; actorUserId: string; ip?: string | null },
): Promise<PublicTimetableSlot> {
  const res = await tx.query(
    `UPDATE timetable_slots
        SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = true
      RETURNING id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
                starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
                archived_at, created_at, updated_at`,
    [input.tenantId, input.slotId],
  );
  const row = res.rows[0] as Parameters<typeof mapSlot>[0] | undefined;
  if (!row) {
    const existing = await getTimetableSlotById(tx, input);
    if (!existing) throw notFound("Timetable slot not found");
    throw validationError("Timetable slot is already archived");
  }
  await recordSecurityEvent(tx, {
    eventType: "academics.timetable.slot_archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { slotId: row.id, classId: row.class_id, dayOfWeek: row.day_of_week },
    ip: input.ip,
  });
  return mapSlot(row);
}

export interface PublicTimetablePublication {
  id: string;
  tenantId: string;
  academic_year_id: string;
  term_id: string | null;
  class_id: string;
  version: number;
  status: "draft" | "published";
  slots_snapshot: PublicTimetableSlot[];
  created_by: string | null;
  published_by: string | null;
  created_at: string;
  published_at: string | null;
}

type PublicationRow = {
  id: string;
  tenant_id: string;
  academic_year_id: string;
  term_id: string | null;
  class_id: string;
  version: number;
  status: "draft" | "published";
  slots_snapshot: PublicTimetableSlot[];
  created_by: string | null;
  published_by: string | null;
  created_at: Date | string;
  published_at: Date | string | null;
};

function mapPublication(r: PublicationRow): PublicTimetablePublication {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    academic_year_id: r.academic_year_id,
    term_id: r.term_id,
    class_id: r.class_id,
    version: r.version,
    status: r.status,
    slots_snapshot: r.slots_snapshot,
    created_by: r.created_by,
    published_by: r.published_by,
    created_at: isoStamp(r.created_at),
    published_at: r.published_at ? isoStamp(r.published_at) : null,
  };
}

export async function createTimetablePublication(
  tx: Tx,
  input: { tenantId: string; class_id: string; term_id?: string | null; actorUserId: string; ip?: string | null },
): Promise<PublicTimetablePublication> {
  const klass = await getClassById(tx, { tenantId: input.tenantId, classId: input.class_id });
  if (input.term_id) {
    const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.term_id });
    if (term.academic_year_id !== klass.academic_year_id) {
      throw validationError("term_id must belong to the class's academic year");
    }
    if (term.archived_at) throw validationError("term_id is an archived term");
  }
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtext('timetable-pub:' || $1 || ':' || $2))`,
    [input.tenantId, input.class_id],
  );
  const nextVer = await tx.query<{ v: number }>(
    `SELECT COALESCE(MAX(version), 0) + 1 AS v FROM timetable_publications WHERE tenant_id = $1 AND class_id = $2`,
    [input.tenantId, input.class_id],
  );
  const slots = await tx.query(
    `SELECT id, tenant_id, class_id, subject_id, teaching_assignment_id, day_of_week,
            starts_at::text AS starts_at, ends_at::text AS ends_at, room, active,
            archived_at, created_at, updated_at
       FROM timetable_slots
      WHERE tenant_id = $1 AND class_id = $2 AND active = true
      ORDER BY day_of_week ASC, starts_at ASC`,
    [input.tenantId, input.class_id],
  );
  const snapshot = slots.rows.map((r) => mapSlot(r as Parameters<typeof mapSlot>[0]));
  const res = await tx.query<PublicationRow>(
    `INSERT INTO timetable_publications
       (tenant_id, academic_year_id, term_id, class_id, version, status, slots_snapshot, created_by)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6::jsonb, $7)
     RETURNING id, tenant_id, academic_year_id, term_id, class_id, version, status, slots_snapshot,
               created_by, published_by, created_at, published_at`,
    [
      input.tenantId,
      klass.academic_year_id,
      input.term_id ?? null,
      input.class_id,
      nextVer.rows[0]!.v,
      JSON.stringify(snapshot),
      input.actorUserId,
    ],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.timetable.publication_drafted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { publicationId: row.id, classId: row.class_id, version: row.version },
    ip: input.ip,
  });
  return mapPublication(row);
}

export async function publishTimetablePublication(
  tx: Tx,
  input: { tenantId: string; publicationId: string; actorUserId: string; ip?: string | null },
): Promise<PublicTimetablePublication> {
  const res = await tx.query<PublicationRow>(
    `UPDATE timetable_publications
        SET status = 'published', published_by = $3, published_at = now()
      WHERE tenant_id = $1 AND id = $2 AND status = 'draft'
      RETURNING id, tenant_id, academic_year_id, term_id, class_id, version, status, slots_snapshot,
                created_by, published_by, created_at, published_at`,
    [input.tenantId, input.publicationId, input.actorUserId],
  );
  const row = res.rows[0];
  if (!row) {
    const exists = await tx.query(`SELECT 1 FROM timetable_publications WHERE tenant_id = $1 AND id = $2`, [
      input.tenantId,
      input.publicationId,
    ]);
    if (exists.rowCount === 0) throw notFound("Timetable publication not found");
    throw conflict("Timetable publication is already published");
  }
  await recordSecurityEvent(tx, {
    eventType: "academics.timetable.published",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { publicationId: row.id, classId: row.class_id, version: row.version },
    ip: input.ip,
  });
  return mapPublication(row);
}

export async function listTimetablePublications(
  tx: Tx,
  input: { tenantId: string; classId?: string; scopeClassIds?: string[] | null; page: PageInput },
): Promise<Page<PublicTimetablePublication>> {
  const clauses = ["tenant_id = $1"];
  const params: unknown[] = [input.tenantId];
  if (input.scopeClassIds !== undefined && input.scopeClassIds !== null) {
    if (input.scopeClassIds.length === 0) {
      return { items: [], page: { limit: input.page.limit, next_cursor: null } };
    }
    params.push(input.scopeClassIds);
    clauses.push(`class_id = ANY($${params.length}::uuid[])`);
  }
  if (input.classId) {
    params.push(input.classId);
    clauses.push(`class_id = $${params.length}`);
  }
  const out = await pageQuery<{ id: string }>(
    tx,
    `SELECT id, tenant_id, academic_year_id, term_id, class_id, version, status, slots_snapshot,
            created_by, published_by, created_at, published_at
       FROM timetable_publications WHERE ${clauses.join(" AND ")}`,
    params,
    { name: "timetable_publications", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  return { items: (out.rows as unknown as PublicationRow[]).map(mapPublication), page: out.page };
}
