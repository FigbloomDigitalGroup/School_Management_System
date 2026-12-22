import type { Tx } from "../../db/sql.js";
import { toCsv } from "./exportFormat.js";
import { buildDocx, buildMultiSheetXlsx, type DocxSection, type XlsxCellValue } from "./ooxml.js";
import { academicsSummary, financeSummary, schoolOverview } from "./overview.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CAP = 10_000;
const HIGH_VOLUME_CAP = 25_000;
const DOCX_SECTION_ROW_CAP = 200;

export interface FullSchoolSection {
  key: string;
  sheetName: string;
  title: string;
  headers: string[];
  rows: XlsxCellValue[][];
  records: Record<string, XlsxCellValue>[];
  truncated: boolean;
}

export interface FullSchoolArchive {
  title: string;
  exportedAt: string;
  sections: FullSchoolSection[];
  totalRows: number;
  truncatedSections: string[];
}

function iso(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function buildSection<T extends Record<string, unknown>>(
  key: string,
  sheetName: string,
  title: string,
  headers: string[],
  rawRows: T[],
  cap: number,
  mapper: (r: T) => { row: XlsxCellValue[]; record: Record<string, XlsxCellValue> },
): FullSchoolSection {
  const truncated = rawRows.length > cap;
  const sliced = truncated ? rawRows.slice(0, cap) : rawRows;
  const rows: XlsxCellValue[][] = [];
  const records: Record<string, XlsxCellValue>[] = [];
  for (const item of sliced) {
    const mapped = mapper(item);
    rows.push(mapped.row);
    records.push(mapped.record);
  }
  return { key, sheetName, title, headers, rows, records, truncated };
}

/**
 * Extracts a record-level school archive across 16 explicit allowlisted sections (no internal
 * columns such as tenant_id, password hashes, tokens, or M-Pesa secrets are ever selected).
 * Safe to run under either `figbloom_app` (sync HTTP) or `figbloom_worker` (async export job).
 */
export async function extractFullSchoolArchive(
  tx: Tx,
  tenantId: string,
  filters: Record<string, unknown>,
): Promise<FullSchoolArchive> {
  const termId = typeof filters.termId === "string" && UUID_RE.test(filters.termId) ? filters.termId : undefined;
  const termParam = termId ?? null;
  const exportedAt = new Date().toISOString();

  // Execute queries sequentially on the single transaction client (pg clients must not overlap queries).
  const overview = await schoolOverview(tx, tenantId);
  const finance = await financeSummary(tx, tenantId, termId);
  const academics = await academicsSummary(tx, tenantId, termId);
  const countsRes = await tx.query<{ active_terms: string; active_classes: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM academic_terms WHERE tenant_id = $1 AND archived_at IS NULL) AS active_terms,
       (SELECT COUNT(*)::text FROM classes WHERE tenant_id = $1 AND active = true AND archived_at IS NULL) AS active_classes`,
    [tenantId],
  );
  const retentionRes = await tx.query<{
    audit_retention_days: number;
    attendance_retention_days: number;
    finance_retention_days: number;
    learner_records_retention_days: number;
    visitor_log_retention_days: number;
    auto_archive_enabled: boolean;
  }>(
    `SELECT audit_retention_days, attendance_retention_days, finance_retention_days,
            learner_records_retention_days, visitor_log_retention_days, auto_archive_enabled
       FROM school_retention_policies
      WHERE tenant_id = $1`,
    [tenantId],
  );

  const summaryRows: XlsxCellValue[][] = [];
  const summaryRecords: Record<string, XlsxCellValue>[] = [];
  const pushSummary = (section: string, obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      const val: XlsxCellValue =
        typeof v === "number" || typeof v === "boolean" || typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v);
      summaryRows.push([section, k, val]);
      summaryRecords.push({ section, metric: k, value: val });
    }
  };
  pushSummary("overview", overview as unknown as Record<string, unknown>);
  pushSummary("finance", finance as unknown as Record<string, unknown>);
  pushSummary("academics", academics as unknown as Record<string, unknown>);
  pushSummary("structure", {
    academic_terms_count: num(countsRes.rows[0]?.active_terms),
    active_classes_count: num(countsRes.rows[0]?.active_classes),
  });
  if (retentionRes.rows[0]) {
    pushSummary("retention_policy", retentionRes.rows[0]);
  }
  const summarySection: FullSchoolSection = {
    key: "summary",
    sheetName: "Summary",
    title: "Summary",
    headers: ["Section", "Metric", "Value"],
    rows: summaryRows,
    records: summaryRecords,
    truncated: false,
  };

  const yearsRes = await tx.query<{
    label: string;
    starts_on: string;
    ends_on: string;
    is_current: boolean;
  }>(
    `SELECT label, starts_on::text, ends_on::text, is_current
       FROM academic_years
      WHERE tenant_id = $1
      ORDER BY starts_on ASC, id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const yearsSection = buildSection(
    "academic_years",
    "Academic Years",
    "Academic Years",
    ["Label", "Starts On", "Ends On", "Is Current"],
    yearsRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.label, r.starts_on, r.ends_on, r.is_current],
      record: { label: r.label, starts_on: r.starts_on, ends_on: r.ends_on, is_current: r.is_current },
    }),
  );

  const termsRes = await tx.query<{
    academic_year: string;
    index: number;
    label: string;
    starts_on: string;
    ends_on: string;
    is_current: boolean;
  }>(
    `SELECT y.label AS academic_year, t.index, t.label, t.starts_on::text, t.ends_on::text, t.is_current
       FROM academic_terms t
       JOIN academic_years y ON y.id = t.academic_year_id AND y.tenant_id = t.tenant_id
      WHERE t.tenant_id = $1
      ORDER BY y.starts_on ASC, t.index ASC, t.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const termsSection = buildSection(
    "academic_terms",
    "Academic Terms",
    "Academic Terms",
    ["Academic Year", "Index", "Label", "Starts On", "Ends On", "Is Current"],
    termsRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.academic_year, r.index, r.label, r.starts_on, r.ends_on, r.is_current],
      record: {
        academic_year: r.academic_year,
        index: r.index,
        label: r.label,
        starts_on: r.starts_on,
        ends_on: r.ends_on,
        is_current: r.is_current,
      },
    }),
  );

  const classesRes = await tx.query<{
    academic_year: string;
    name: string;
    education_level: string | null;
    form_level: number | null;
    pathway: string | null;
    stream: string | null;
    active: boolean;
    archived_at: Date | string | null;
  }>(
    `SELECT y.label AS academic_year, c.name, c.education_level, c.form_level, c.pathway, c.stream, c.active, c.archived_at
       FROM classes c
       JOIN academic_years y ON y.id = c.academic_year_id AND y.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1
      ORDER BY y.starts_on ASC, c.name ASC, c.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const classesSection = buildSection(
    "classes",
    "Classes",
    "Classes",
    ["Academic Year", "Name", "Education Level", "Form Level", "Pathway", "Stream", "Active", "Archived At"],
    classesRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.academic_year, r.name, r.education_level ?? "", r.form_level ?? "", r.pathway ?? "", r.stream ?? "", r.active, iso(r.archived_at)],
      record: {
        academic_year: r.academic_year,
        name: r.name,
        education_level: r.education_level ?? "",
        form_level: r.form_level ?? "",
        pathway: r.pathway ?? "",
        stream: r.stream ?? "",
        active: r.active,
        archived_at: iso(r.archived_at),
      },
    }),
  );

  const subjectsRes = await tx.query<{
    code: string;
    name: string;
    education_level: string | null;
    min_form_level: number | null;
    max_form_level: number | null;
    is_core: boolean;
    active: boolean;
    archived_at: Date | string | null;
  }>(
    `SELECT code, name, education_level, min_form_level, max_form_level, is_core, active, archived_at
       FROM subjects
      WHERE tenant_id = $1
      ORDER BY code ASC, id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const subjectsSection = buildSection(
    "subjects",
    "Subjects",
    "Subjects",
    ["Code", "Name", "Education Level", "Min Form Level", "Max Form Level", "Is Core", "Active", "Archived At"],
    subjectsRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.code, r.name, r.education_level ?? "", r.min_form_level ?? "", r.max_form_level ?? "", r.is_core, r.active, iso(r.archived_at)],
      record: {
        code: r.code,
        name: r.name,
        education_level: r.education_level ?? "",
        min_form_level: r.min_form_level ?? "",
        max_form_level: r.max_form_level ?? "",
        is_core: r.is_core,
        active: r.active,
        archived_at: iso(r.archived_at),
      },
    }),
  );

  const staffRes = await tx.query<{
    full_name: string;
    staff_title: string | null;
    classification: string;
    email: string | null;
    phone: string | null;
    active: boolean;
    archived_at: Date | string | null;
  }>(
    `SELECT full_name, staff_title, classification, email, phone, active, archived_at
       FROM staff_members
      WHERE tenant_id = $1
      ORDER BY full_name ASC, id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const staffSection = buildSection(
    "staff",
    "Staff",
    "Staff",
    ["Full Name", "Staff Title", "Classification", "Email", "Phone", "Active", "Archived At"],
    staffRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.full_name, r.staff_title ?? "", r.classification, r.email ?? "", r.phone ?? "", r.active, iso(r.archived_at)],
      record: {
        full_name: r.full_name,
        staff_title: r.staff_title ?? "",
        classification: r.classification,
        email: r.email ?? "",
        phone: r.phone ?? "",
        active: r.active,
        archived_at: iso(r.archived_at),
      },
    }),
  );

  const learnersRes = await tx.query<{
    admission_no: string;
    full_name: string;
    gender: string;
    date_of_birth: string | null;
    boarding: boolean;
    upi_no: string | null;
    birth_cert_no: string | null;
    nationality: string | null;
    religion: string | null;
    previous_school: string | null;
    home_address: string | null;
    active: boolean;
    departure_reason: string | null;
    archived_at: Date | string | null;
    anonymized_at: Date | string | null;
  }>(
    `SELECT admission_no, full_name, gender, date_of_birth::text, boarding, upi_no, birth_cert_no,
            nationality, religion, previous_school, home_address, active, departure_reason, archived_at, anonymized_at
       FROM learners
      WHERE tenant_id = $1
      ORDER BY admission_no ASC, id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const learnersSection = buildSection(
    "learners",
    "Learners",
    "Learners",
    [
      "Admission No",
      "Full Name",
      "Gender",
      "Date of Birth",
      "Boarding",
      "UPI No",
      "Birth Cert No",
      "Nationality",
      "Religion",
      "Previous School",
      "Home Address",
      "Active",
      "Departure Reason",
      "Archived At",
      "Anonymized At",
    ],
    learnersRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [
        r.admission_no,
        r.full_name,
        r.gender,
        r.date_of_birth ?? "",
        r.boarding,
        r.upi_no ?? "",
        r.birth_cert_no ?? "",
        r.nationality ?? "",
        r.religion ?? "",
        r.previous_school ?? "",
        r.home_address ?? "",
        r.active,
        r.departure_reason ?? "",
        iso(r.archived_at),
        iso(r.anonymized_at),
      ],
      record: {
        admission_no: r.admission_no,
        full_name: r.full_name,
        gender: r.gender,
        date_of_birth: r.date_of_birth ?? "",
        boarding: r.boarding,
        upi_no: r.upi_no ?? "",
        birth_cert_no: r.birth_cert_no ?? "",
        nationality: r.nationality ?? "",
        religion: r.religion ?? "",
        previous_school: r.previous_school ?? "",
        home_address: r.home_address ?? "",
        active: r.active,
        departure_reason: r.departure_reason ?? "",
        archived_at: iso(r.archived_at),
        anonymized_at: iso(r.anonymized_at),
      },
    }),
  );

  const guardiansRes = await tx.query<{
    guardian_name: string;
    phone: string | null;
    alt_phone: string | null;
    email: string | null;
    learner_admission_no: string | null;
    learner_name: string | null;
    relationship: string | null;
    is_primary_payer: boolean | null;
  }>(
    `SELECT g.full_name AS guardian_name, g.phone, g.alt_phone, g.email,
            l.admission_no AS learner_admission_no, l.full_name AS learner_name,
            gl.relationship, gl.is_primary_payer
       FROM guardians g
       LEFT JOIN guardian_links gl ON gl.guardian_id = g.id AND gl.tenant_id = g.tenant_id
       LEFT JOIN learners l ON l.id = gl.learner_id AND l.tenant_id = g.tenant_id
      WHERE g.tenant_id = $1
      ORDER BY g.full_name ASC, l.admission_no ASC NULLS LAST, g.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const guardiansSection = buildSection(
    "guardians",
    "Guardians",
    "Guardians",
    ["Guardian Name", "Phone", "Alt Phone", "Email", "Learner Admission No", "Learner Name", "Relationship", "Is Primary Payer"],
    guardiansRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [
        r.guardian_name,
        r.phone ?? "",
        r.alt_phone ?? "",
        r.email ?? "",
        r.learner_admission_no ?? "",
        r.learner_name ?? "",
        r.relationship ?? "",
        r.is_primary_payer ?? "",
      ],
      record: {
        guardian_name: r.guardian_name,
        phone: r.phone ?? "",
        alt_phone: r.alt_phone ?? "",
        email: r.email ?? "",
        learner_admission_no: r.learner_admission_no ?? "",
        learner_name: r.learner_name ?? "",
        relationship: r.relationship ?? "",
        is_primary_payer: r.is_primary_payer ?? "",
      },
    }),
  );

  const enrolmentsRes = await tx.query<{
    academic_year: string;
    class_name: string;
    admission_no: string;
    learner_name: string;
    active: boolean;
    archived_at: Date | string | null;
  }>(
    `SELECT y.label AS academic_year, c.name AS class_name, l.admission_no, l.full_name AS learner_name,
            cm.active, cm.archived_at
       FROM class_memberships cm
       JOIN academic_years y ON y.id = cm.academic_year_id AND y.tenant_id = cm.tenant_id
       JOIN classes c ON c.id = cm.class_id AND c.tenant_id = cm.tenant_id
       JOIN learners l ON l.id = cm.learner_id AND l.tenant_id = cm.tenant_id
      WHERE cm.tenant_id = $1
      ORDER BY y.starts_on ASC, c.name ASC, l.admission_no ASC, cm.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const enrolmentsSection = buildSection(
    "class_enrolments",
    "Class Enrolments",
    "Class Enrolments",
    ["Academic Year", "Class Name", "Admission No", "Learner Name", "Active", "Archived At"],
    enrolmentsRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.academic_year, r.class_name, r.admission_no, r.learner_name, r.active, iso(r.archived_at)],
      record: {
        academic_year: r.academic_year,
        class_name: r.class_name,
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        active: r.active,
        archived_at: iso(r.archived_at),
      },
    }),
  );

  const marksRes = await tx.query<{
    term: string;
    class_name: string;
    subject_code: string;
    assessment_title: string;
    kind: string;
    max_score: string;
    status: string;
    admission_no: string;
    learner_name: string;
    score: string | null;
    absence: string | null;
    grade: string | null;
    marked_at: Date | string;
  }>(
    `SELECT t.label AS term, c.name AS class_name, s.code AS subject_code, a.title AS assessment_title,
            a.kind, a.max_score::text, a.status, l.admission_no, l.full_name AS learner_name,
            m.score::text, m.absence, m.grade, m.marked_at
       FROM mark_entries m
       JOIN assessments a ON a.id = m.assessment_id AND a.tenant_id = m.tenant_id
       JOIN academic_terms t ON t.id = a.term_id AND t.tenant_id = m.tenant_id
       JOIN classes c ON c.id = a.class_id AND c.tenant_id = m.tenant_id
       JOIN subjects s ON s.id = a.subject_id AND s.tenant_id = m.tenant_id
       JOIN learners l ON l.id = m.learner_id AND l.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1
        AND ($2::uuid IS NULL OR a.term_id = $2::uuid)
      ORDER BY t.starts_on DESC, c.name ASC, a.title ASC, l.admission_no ASC, m.id ASC
      LIMIT $3`,
    [tenantId, termParam, HIGH_VOLUME_CAP + 1],
  );
  const marksSection = buildSection(
    "marks",
    "Marks",
    "Marks",
    ["Term", "Class", "Subject Code", "Assessment", "Kind", "Max Score", "Status", "Admission No", "Learner Name", "Score", "Absence", "Grade", "Marked At"],
    marksRes.rows,
    HIGH_VOLUME_CAP,
    (r) => ({
      row: [r.term, r.class_name, r.subject_code, r.assessment_title, r.kind, num(r.max_score), r.status, r.admission_no, r.learner_name, r.score === null ? "" : num(r.score), r.absence ?? "", r.grade ?? "", iso(r.marked_at)],
      record: {
        term: r.term,
        class_name: r.class_name,
        subject_code: r.subject_code,
        assessment_title: r.assessment_title,
        kind: r.kind,
        max_score: num(r.max_score),
        status: r.status,
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        score: r.score === null ? "" : num(r.score),
        absence: r.absence ?? "",
        grade: r.grade ?? "",
        marked_at: iso(r.marked_at),
      },
    }),
  );

  const attendanceRes = await tx.query<{
    taken_on: string;
    session: string;
    term: string;
    class_name: string;
    admission_no: string;
    learner_name: string;
    mark: string;
    note: string | null;
  }>(
    `SELECT x.taken_on::text, x.session, t.label AS term, c.name AS class_name,
            l.admission_no, l.full_name AS learner_name, x.mark, x.note
       FROM (
         SELECT id, tenant_id, taken_on, 'morning'::text AS session, term_id, class_id, learner_id, mark, note
           FROM attendance
          WHERE tenant_id = $1 AND ($2::uuid IS NULL OR term_id = $2::uuid)
         UNION ALL
         SELECT id, tenant_id, taken_on, 'afternoon'::text AS session, term_id, class_id, learner_id, mark, note
           FROM attendance_afternoon
          WHERE tenant_id = $1 AND ($2::uuid IS NULL OR term_id = $2::uuid)
       ) x
       JOIN academic_terms t ON t.id = x.term_id AND t.tenant_id = x.tenant_id
       JOIN classes c ON c.id = x.class_id AND c.tenant_id = x.tenant_id
       JOIN learners l ON l.id = x.learner_id AND l.tenant_id = x.tenant_id
      ORDER BY x.taken_on DESC, x.session ASC, c.name ASC, l.admission_no ASC, x.id ASC
      LIMIT $3`,
    [tenantId, termParam, HIGH_VOLUME_CAP + 1],
  );
  const attendanceSection = buildSection(
    "attendance",
    "Attendance",
    "Attendance",
    ["Date", "Session", "Term", "Class", "Admission No", "Learner Name", "Mark", "Note"],
    attendanceRes.rows,
    HIGH_VOLUME_CAP,
    (r) => ({
      row: [r.taken_on, r.session, r.term, r.class_name, r.admission_no, r.learner_name, r.mark, r.note ?? ""],
      record: {
        taken_on: r.taken_on,
        session: r.session,
        term: r.term,
        class_name: r.class_name,
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        mark: r.mark,
        note: r.note ?? "",
      },
    }),
  );

  const invoicesRes = await tx.query<{
    term: string;
    admission_no: string;
    learner_name: string;
    currency: string;
    due_on: string;
    lines_minor: string;
    charges_minor: string;
    adjustments_minor: string;
    total_minor: string;
    paid_minor: string;
    balance_minor: string;
    voided_at: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT t.label AS term, l.admission_no, l.full_name AS learner_name, i.currency, i.due_on::text,
            i.lines_minor::text, i.charges_minor::text, i.adjustments_minor::text,
            i.total_minor::text, i.paid_minor::text, (i.total_minor - i.paid_minor)::text AS balance_minor,
            i.voided_at, i.created_at
       FROM finance_invoices i
       JOIN academic_terms t ON t.id = i.term_id AND t.tenant_id = i.tenant_id
       JOIN learners l ON l.id = i.learner_id AND l.tenant_id = i.tenant_id
      WHERE i.tenant_id = $1
        AND ($2::uuid IS NULL OR i.term_id = $2::uuid)
      ORDER BY t.starts_on DESC, l.admission_no ASC, i.created_at ASC, i.id ASC
      LIMIT $3`,
    [tenantId, termParam, DEFAULT_CAP + 1],
  );
  const invoicesSection = buildSection(
    "invoices",
    "Invoices",
    "Invoices",
    ["Term", "Admission No", "Learner Name", "Currency", "Due On", "Lines Minor", "Charges Minor", "Adjustments Minor", "Total Minor", "Paid Minor", "Balance Minor", "Voided At", "Created At"],
    invoicesRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [
        r.term,
        r.admission_no,
        r.learner_name,
        r.currency.trim(),
        r.due_on,
        num(r.lines_minor),
        num(r.charges_minor),
        num(r.adjustments_minor),
        num(r.total_minor),
        num(r.paid_minor),
        num(r.balance_minor),
        iso(r.voided_at),
        iso(r.created_at),
      ],
      record: {
        term: r.term,
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        currency: r.currency.trim(),
        due_on: r.due_on,
        lines_minor: num(r.lines_minor),
        charges_minor: num(r.charges_minor),
        adjustments_minor: num(r.adjustments_minor),
        total_minor: num(r.total_minor),
        paid_minor: num(r.paid_minor),
        balance_minor: num(r.balance_minor),
        voided_at: iso(r.voided_at),
        created_at: iso(r.created_at),
      },
    }),
  );

  const paymentsRes = await tx.query<{
    term: string;
    admission_no: string;
    learner_name: string;
    currency: string;
    amount_minor: string;
    method: string;
    status: string;
    reference: string | null;
    mpesa_receipt: string | null;
    completed_at: Date | string | null;
    created_at: Date | string;
  }>(
    `SELECT t.label AS term, l.admission_no, l.full_name AS learner_name, p.currency, p.amount_minor::text,
            p.method, p.status, p.reference, p.mpesa_receipt, p.completed_at, p.created_at
       FROM finance_payments p
       JOIN finance_invoices i ON i.id = p.invoice_id AND i.tenant_id = p.tenant_id
       JOIN academic_terms t ON t.id = i.term_id AND t.tenant_id = p.tenant_id
       JOIN learners l ON l.id = i.learner_id AND l.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1
        AND ($2::uuid IS NULL OR i.term_id = $2::uuid)
      ORDER BY p.created_at DESC, p.id ASC
      LIMIT $3`,
    [tenantId, termParam, DEFAULT_CAP + 1],
  );
  const paymentsSection = buildSection(
    "payments",
    "Payments",
    "Payments",
    ["Term", "Admission No", "Learner Name", "Currency", "Amount Minor", "Method", "Status", "Reference", "M-Pesa Receipt", "Completed At", "Created At"],
    paymentsRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.term, r.admission_no, r.learner_name, r.currency.trim(), num(r.amount_minor), r.method, r.status, r.reference ?? "", r.mpesa_receipt ?? "", iso(r.completed_at), iso(r.created_at)],
      record: {
        term: r.term,
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        currency: r.currency.trim(),
        amount_minor: num(r.amount_minor),
        method: r.method,
        status: r.status,
        reference: r.reference ?? "",
        mpesa_receipt: r.mpesa_receipt ?? "",
        completed_at: iso(r.completed_at),
        created_at: iso(r.created_at),
      },
    }),
  );

  const boardingRes = await tx.query<{
    house_name: string;
    gender: string;
    admission_no: string;
    learner_name: string;
    bed_label: string;
    status: string;
    allocated_at: Date | string;
    vacated_at: Date | string | null;
  }>(
    `SELECT h.name AS house_name, h.gender, l.admission_no, l.full_name AS learner_name,
            ba.bed_label, ba.status, ba.allocated_at, ba.vacated_at
       FROM boarding_allocations ba
       JOIN boarding_houses h ON h.id = ba.house_id AND h.tenant_id = ba.tenant_id
       JOIN learners l ON l.id = ba.learner_id AND l.tenant_id = ba.tenant_id
      WHERE ba.tenant_id = $1
      ORDER BY h.name ASC, ba.bed_label ASC, ba.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const boardingSection = buildSection(
    "boarding",
    "Boarding",
    "Boarding",
    ["House Name", "Gender", "Admission No", "Learner Name", "Bed Label", "Status", "Allocated At", "Vacated At"],
    boardingRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.house_name, r.gender, r.admission_no, r.learner_name, r.bed_label, r.status, iso(r.allocated_at), iso(r.vacated_at)],
      record: {
        house_name: r.house_name,
        gender: r.gender,
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        bed_label: r.bed_label,
        status: r.status,
        allocated_at: iso(r.allocated_at),
        vacated_at: iso(r.vacated_at),
      },
    }),
  );

  const exeatsRes = await tx.query<{
    admission_no: string;
    learner_name: string;
    reason: string;
    destination: string;
    status: string;
    departure_at: Date | string;
    expected_return_at: Date | string;
    returned_at: Date | string | null;
  }>(
    `SELECT l.admission_no, l.full_name AS learner_name, e.reason, e.destination, e.status,
            e.departure_at, e.expected_return_at, e.returned_at
       FROM learner_exeats e
       JOIN learners l ON l.id = e.learner_id AND l.tenant_id = e.tenant_id
      WHERE e.tenant_id = $1
      ORDER BY e.departure_at DESC, e.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const exeatsSection = buildSection(
    "exeats",
    "Exeats",
    "Exeats",
    ["Admission No", "Learner Name", "Reason", "Destination", "Status", "Departure At", "Expected Return At", "Returned At"],
    exeatsRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.admission_no, r.learner_name, r.reason, r.destination, r.status, iso(r.departure_at), iso(r.expected_return_at), iso(r.returned_at)],
      record: {
        admission_no: r.admission_no,
        learner_name: r.learner_name,
        reason: r.reason,
        destination: r.destination,
        status: r.status,
        departure_at: iso(r.departure_at),
        expected_return_at: iso(r.expected_return_at),
        returned_at: iso(r.returned_at),
      },
    }),
  );

  const loansRes = await tx.query<{
    accession_code: string;
    book_title: string;
    isbn: string | null;
    admission_no: string | null;
    learner_name: string | null;
    status: string;
    borrowed_at: Date | string;
    due_at: Date | string;
    returned_at: Date | string | null;
  }>(
    `SELECT b.accession_code, b.title AS book_title, b.isbn,
            l.admission_no, l.full_name AS learner_name,
            ll.status, ll.borrowed_at, ll.due_at, ll.returned_at
       FROM library_loans ll
       JOIN library_books b ON b.id = ll.book_id AND b.tenant_id = ll.tenant_id
       LEFT JOIN learners l ON l.id = ll.learner_id AND l.tenant_id = ll.tenant_id
      WHERE ll.tenant_id = $1
      ORDER BY ll.borrowed_at DESC, ll.id ASC
      LIMIT $2`,
    [tenantId, DEFAULT_CAP + 1],
  );
  const libraryLoansSection = buildSection(
    "library_loans",
    "Library Loans",
    "Library Loans",
    ["Accession Code", "Book Title", "ISBN", "Admission No", "Learner Name", "Status", "Borrowed At", "Due At", "Returned At"],
    loansRes.rows,
    DEFAULT_CAP,
    (r) => ({
      row: [r.accession_code, r.book_title, r.isbn ?? "", r.admission_no ?? "", r.learner_name ?? "", r.status, iso(r.borrowed_at), iso(r.due_at), iso(r.returned_at)],
      record: {
        accession_code: r.accession_code,
        book_title: r.book_title,
        isbn: r.isbn ?? "",
        admission_no: r.admission_no ?? "",
        learner_name: r.learner_name ?? "",
        status: r.status,
        borrowed_at: iso(r.borrowed_at),
        due_at: iso(r.due_at),
        returned_at: iso(r.returned_at),
      },
    }),
  );

  const sections: FullSchoolSection[] = [
    summarySection,
    yearsSection,
    termsSection,
    classesSection,
    subjectsSection,
    staffSection,
    learnersSection,
    guardiansSection,
    enrolmentsSection,
    marksSection,
    attendanceSection,
    invoicesSection,
    paymentsSection,
    boardingSection,
    exeatsSection,
    libraryLoansSection,
  ];

  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0);
  const truncatedSections = sections.filter((s) => s.truncated).map((s) => s.key);
  if (truncatedSections.length > 0) {
    // The XLSX and CSV have no other place to say that a section hit its row limit; a school must never believe an
    // incomplete archive is complete (for example before deleting data). Added only when it applies.
    const list = truncatedSections.join(", ");
    summarySection.rows.push(["export", "truncated_sections", list]);
    summarySection.records.push({ section: "export", metric: "truncated_sections", value: list });
  }

  return {
    title: "Full School Data Export",
    exportedAt,
    sections,
    totalRows,
    truncatedSections,
  };
}

/** Flattens a multi-section archive into a rectangular table for CSV / legacy single-table consumers. */
export function flattenFullSchoolArchive(archive: FullSchoolArchive): {
  title: string;
  headers: string[];
  rows: XlsxCellValue[][];
} {
  const rows: XlsxCellValue[][] = [];
  for (const s of archive.sections) {
    if (s.key === "summary") {
      for (const r of s.rows) {
        rows.push([String(r[0] ?? "summary"), String(r[1] ?? ""), r[2] ?? ""]);
      }
      continue;
    }
    for (const rec of s.records) {
      const firstVal = Object.values(rec)[0];
      rows.push([s.key, firstVal === null || firstVal === undefined ? "" : String(firstVal), JSON.stringify(rec)]);
    }
  }
  return { title: archive.title, headers: ["Section", "Record", "Fields"], rows };
}

const CONTENT_TYPES = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  csv: "text/csv",
  json: "application/json",
} as const;

export function renderFullSchoolArtifact(
  format: "xlsx" | "docx" | "csv" | "json",
  archive: FullSchoolArchive,
): { buffer: Buffer; contentType: string; fileName: string } {
  const fileName = `figbloom-full_school.${format}`;
  const contentType = CONTENT_TYPES[format];

  if (format === "xlsx") {
    return {
      buffer: buildMultiSheetXlsx({
        title: archive.title,
        sheets: archive.sections.map((s) => ({
          name: s.sheetName,
          headers: s.headers,
          rows: s.rows,
        })),
      }),
      contentType,
      fileName,
    };
  }

  if (format === "json") {
    const row_counts: Record<string, number> = {};
    const sections: Record<string, Record<string, XlsxCellValue>[]> = {};
    for (const s of archive.sections) {
      row_counts[s.key] = s.records.length;
      sections[s.key] = s.records;
    }
    return {
      buffer: Buffer.from(
        JSON.stringify(
          {
            format_version: 2,
            title: archive.title,
            exported_at: archive.exportedAt,
            total_rows: archive.totalRows,
            truncated_sections: archive.truncatedSections,
            row_counts,
            sections,
          },
          null,
          2,
        ),
        "utf8",
      ),
      contentType,
      fileName,
    };
  }

  if (format === "csv") {
    const flat = flattenFullSchoolArchive(archive);
    return {
      buffer: Buffer.from(toCsv(flat.headers, flat.rows), "utf8"),
      contentType,
      fileName,
    };
  }

  const docxSections: DocxSection[] = archive.sections.map((s) => {
    const limit = s.key === "summary" ? s.rows.length : DOCX_SECTION_ROW_CAP;
    const shown = s.rows.slice(0, limit);
    const paragraphs: string[] = [];
    if (s.rows.length > limit) {
      paragraphs.push(`Showing first ${limit} of ${s.rows.length} rows. Use XLSX or JSON for the complete section.`);
    }
    if (s.truncated) {
      paragraphs.push("Section reached the export row limit and was truncated.");
    }
    return {
      heading: `${s.title} (${s.rows.length})`,
      ...(paragraphs.length > 0 ? { paragraphs } : {}),
      table: {
        headers: s.headers,
        rows: shown.map((row) => row.map((v) => (v === null || v === undefined ? "" : String(v)))),
      },
    };
  });

  return {
    buffer: buildDocx({
      title: archive.title,
      subtitle: `Exported at ${archive.exportedAt}`,
      metadata: [
        ["Dataset", "full_school"],
        ["Total Rows", String(archive.totalRows)],
        ["Sections", String(archive.sections.length)],
        ["Truncated Sections", archive.truncatedSections.length > 0 ? archive.truncatedSections.join(", ") : "None"],
      ],
      sections: docxSections,
    }),
    contentType,
    fileName,
  };
}
