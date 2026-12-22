import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { mpesaProviderFromConfig } from "../src/modules/finance/mpesaProvider.js";
import { parseZipEntries } from "../src/modules/reporting/ooxml.js";
import { InMemoryStorageProvider, setStorageProviderForTesting } from "../src/modules/storage/storageProvider.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";

describe("FIG-1883: real full_school export, retention enforcement, and arrears import guard (migration 194)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let adminAToken: string;
  let workerPool: ReturnType<typeof createPool>;
  let yearA: string;
  let termA: string;
  let classA: string;
  let subjectA: string;
  let learnerA: string;
  let learnerFormula: string;
  let invoiceA: string;
  let learnerB: string;

  const hA = () => ({ authorization: `Bearer ${adminAToken}`, "x-tenant-id": ids.tenantA });

  async function reauth(token: string, tenantId: string) {
    const r = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/reauth",
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenantId },
      payload: { password: PASSWORD },
    });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;

    const workerPassword = `wrk_${randomUUID().replace(/-/g, "")}`;
    await ctx.pool.query(`ALTER ROLE figbloom_worker WITH LOGIN PASSWORD '${workerPassword}'`);
    const workerUrl = new URL(process.env.MIGRATION_DATABASE_URL!);
    workerUrl.username = "figbloom_worker";
    workerUrl.password = workerPassword;
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2, applicationName: "figbloom-test-worker-1883" });

    adminAToken = (
      await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } })
    ).json().token as string;

    // Tenant A academic structure
    const yRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/academic-years`,
      headers: hA(),
      payload: { label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true },
    });
    expect(yRes.statusCode, JSON.stringify(yRes.json())).toBe(201);
    yearA = yRes.json().academic_year.id as string;

    const tRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/academic-terms`,
      headers: hA(),
      payload: { academic_year_id: yearA, index: 1, label: "Term 1 2026", starts_on: "2026-01-05", ends_on: "2026-04-10", is_current: true },
    });
    expect(tRes.statusCode, JSON.stringify(tRes.json())).toBe(201);
    termA = tRes.json().term.id as string;

    const sRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/subjects`,
      headers: hA(),
      payload: { code: "MAT1883", name: "Mathematics", education_level: "primary", min_form_level: 1, max_form_level: 6, is_core: true },
    });
    expect(sRes.statusCode, JSON.stringify(sRes.json())).toBe(201);
    subjectA = sRes.json().subject.id as string;

    const cRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/classes`,
      headers: hA(),
      payload: { academic_year_id: yearA, name: "Grade 4 East", education_level: "primary", form_level: 4, stream: "East" },
    });
    expect(cRes.statusCode, JSON.stringify(cRes.json())).toBe(201);
    classA = cRes.json().school_class.id as string;

    // Staff, learners (including formula-injection name directly in DB), guardian + link, enrolment
    const stRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO staff_members (tenant_id, full_name, staff_title, classification, email, phone)
       VALUES ($1, 'Grace Teacher', 'Senior Teacher', 'teacher', 'grace@school-a.example', '+254700111222')
       RETURNING id`,
      [ids.tenantA],
    );
    expect(stRes.rows[0]?.id).toBeTruthy();

    const lRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/learners`,
      headers: hA(),
      payload: { full_name: "Amina Export", admission_no: "ADM-1883-1", date_of_birth: "2015-03-10", gender: "female", boarding: true },
    });
    expect(lRes.statusCode, JSON.stringify(lRes.json())).toBe(201);
    learnerA = lRes.json().learner.id as string;

    const fRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, date_of_birth)
       VALUES ($1, 'ADM-1883-F', '=SUM(A1:A2)', 'male', '2015-04-11')
       RETURNING id`,
      [ids.tenantA],
    );
    learnerFormula = fRes.rows[0]!.id;

    const gRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO guardians (tenant_id, full_name, phone, email)
       VALUES ($1, 'Mary Guardian', '+254700999888', 'mary@family.example')
       RETURNING id`,
      [ids.tenantA],
    );
    await ctx.pool.query(
      `INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer)
       VALUES ($1, $2, $3, 'mother', true)`,
      [ids.tenantA, gRes.rows[0]!.id, learnerA],
    );

    await ctx.pool.query(
      `INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id)
       VALUES ($1, $2, $3, $4)`,
      [ids.tenantA, learnerA, classA, yearA],
    );

    // Assessment + mark (insert while draft, then publish)
    const assRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO assessments (tenant_id, class_id, subject_id, term_id, title, kind, max_score, status)
       VALUES ($1, $2, $3, $4, 'Midterm Math', 'exam', 100, 'draft')
       RETURNING id`,
      [ids.tenantA, classA, subjectA, termA],
    );
    await ctx.pool.query(
      `INSERT INTO mark_entries (tenant_id, assessment_id, learner_id, score, grade)
       VALUES ($1, $2, $3, 88, 'EE')`,
      [ids.tenantA, assRes.rows[0]!.id, learnerA],
    );
    await ctx.pool.query(
      `UPDATE assessments SET status = 'published', published_at = now() WHERE id = $1`,
      [assRes.rows[0]!.id],
    );

    // Attendance (recent, within Term 1 2026: 2026-01-05..2026-04-10)
    await ctx.pool.query(
      `INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark, note)
       VALUES ($1, $2, $3, $4, $5, '2026-02-10', 'present', 'On time')`,
      [ids.tenantA, learnerA, classA, termA, ids.adminA],
    );

    // Finance invoice + payment
    const feeRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor)
       VALUES ($1, $2, 'Tuition', 1500000)
       RETURNING id`,
      [ids.tenantA, termA],
    );
    const invRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on, created_by)
       VALUES ($1, $2, $3, '2026-04-01', $4)
       RETURNING id`,
      [ids.tenantA, learnerA, termA, ids.adminA],
    );
    invoiceA = invRes.rows[0]!.id;
    await ctx.pool.query(
      `INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor)
       VALUES ($1, $2, $3, 'Tuition', 1500000)`,
      [ids.tenantA, invoiceA, feeRes.rows[0]!.id],
    );
    await ctx.pool.query(
      `INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, reference, recorded_by, completed_at)
       VALUES ($1, $2, 500000, 'cash', 'success', 'CASH-1883-1', $3, now())`,
      [ids.tenantA, invoiceA, ids.adminA],
    );

    // Boarding, exeat, library
    const houseRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO boarding_houses (tenant_id, name, gender, capacity)
       VALUES ($1, 'Acacia House', 'girls', 40)
       RETURNING id`,
      [ids.tenantA],
    );
    await ctx.pool.query(
      `INSERT INTO boarding_allocations (tenant_id, house_id, learner_id, academic_year_id, bed_label, allocated_by)
       VALUES ($1, $2, $3, $4, 'A-12', $5)`,
      [ids.tenantA, houseRes.rows[0]!.id, learnerA, yearA, ids.adminA],
    );
    await ctx.pool.query(
      `INSERT INTO learner_exeats (tenant_id, learner_id, reason, destination, guardian_contact, departure_at, expected_return_at, status, requested_by)
       VALUES ($1, $2, 'Medical appointment', 'Nairobi Clinic', '+254700999888', now(), now() + interval '1 day', 'approved', $3)`,
      [ids.tenantA, learnerA, ids.adminA],
    );
    const bookRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO library_books (tenant_id, title, accession_code, isbn, copies_total, copies_available)
       VALUES ($1, 'Kenyan History', 'LIB-1883-1', '978-9966-000-01', 3, 2)
       RETURNING id`,
      [ids.tenantA],
    );
    await ctx.pool.query(
      `INSERT INTO library_loans (tenant_id, book_id, learner_id, due_at, status, issued_by)
       VALUES ($1, $2, $3, now() + interval '14 days', 'borrowed', $4)`,
      [ids.tenantA, bookRes.rows[0]!.id, learnerA, ids.adminA],
    );

    // Tenant B data (must never leak into tenant A's export or be touched by tenant A's retention)
    const lbRes = await ctx.pool.query<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender)
       VALUES ($1, 'B-SECRET-999', 'TenantB Confidential Learner', 'female')
       RETURNING id`,
      [ids.tenantB],
    );
    learnerB = lbRes.rows[0]!.id;

    // Seed custom retention policy for Tenant A (auto_archive_enabled = false initially)
    await reauth(adminAToken, ids.tenantA);
    const retRes = await ctx.app.inject({
      method: "PUT",
      url: `/v1/tenants/${ids.tenantA}/retention-policy`,
      headers: hA(),
      payload: {
        audit_retention_days: 2555,
        attendance_retention_days: 365,
        finance_retention_days: 2555,
        learner_records_retention_days: 1825,
        visitor_log_retention_days: 30,
        auto_archive_enabled: false,
      },
    });
    expect(retRes.statusCode, JSON.stringify(retRes.json())).toBe(200);
  }, 120_000);

  afterEach(() => {
    setStorageProviderForTesting(null);
  });

  afterAll(async () => {
    setStorageProviderForTesting(null);
    if (workerPool) await workerPool.end();
    if (ctx) {
      await ctx.app.close();
      await ctx.pool.end();
    }
  });

  it("exports a real multi-section full_school archive (XLSX, JSON, CSV, DOCX) with isolation and formula neutralization", async () => {
    // 1. Multi-sheet XLSX
    const xlsxRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/reports/export?kind=full_school&format=xlsx`,
      headers: hA(),
    });
    expect(xlsxRes.statusCode).toBe(200);
    expect(xlsxRes.headers["content-type"]).toContain("spreadsheetml.sheet");
    const entries = parseZipEntries(xlsxRes.rawPayload);
    expect(entries.has("xl/workbook.xml")).toBe(true);
    const workbookXml = entries.get("xl/workbook.xml")!.toString("utf8");
    expect(workbookXml).toContain('name="Summary"');
    expect(workbookXml).toContain('name="Learners"');
    expect(workbookXml).toContain('name="Guardians"');
    expect(workbookXml).toContain('name="Invoices"');
    expect(workbookXml).toContain('name="Payments"');
    expect(workbookXml).toContain('name="Attendance"');
    expect(workbookXml).toContain('name="Library Loans"');
    for (let i = 1; i <= 16; i++) {
      expect(entries.has(`xl/worksheets/sheet${i}.xml`), `sheet${i}.xml`).toBe(true);
    }
    const allSheetsXml = [...entries.entries()]
      .filter(([name]) => name.startsWith("xl/worksheets/"))
      .map(([, buf]) => buf.toString("utf8"))
      .join("\n");
    expect(allSheetsXml).toContain("Amina Export");
    expect(allSheetsXml).toContain("Mary Guardian");
    expect(allSheetsXml).toContain("Midterm Math");
    expect(allSheetsXml).toContain("CASH-1883-1");
    expect(allSheetsXml).toContain("Acacia House");
    expect(allSheetsXml).toContain("Medical appointment");
    expect(allSheetsXml).toContain("Kenyan History");
    expect(allSheetsXml).toContain("&apos;=SUM(A1:A2)");
    expect(allSheetsXml).not.toContain("<f>");
    expect(allSheetsXml).not.toContain("TenantB Confidential Learner");
    expect(allSheetsXml).not.toContain("password_hash");
    expect(allSheetsXml).not.toContain("tenant_id");

    // 2. Structured JSON (format_version: 2)
    const jsonRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/reports/export?kind=full_school&format=json`,
      headers: hA(),
    });
    expect(jsonRes.statusCode).toBe(200);
    const json = jsonRes.json() as {
      format_version: number;
      total_rows: number;
      truncated_sections: string[];
      row_counts: Record<string, number>;
      sections: Record<string, Array<Record<string, unknown>>>;
    };
    expect(json.format_version).toBe(2);
    expect(json.truncated_sections).toEqual([]);
    expect(json.row_counts.learners).toBe(2);
    expect(json.row_counts.guardians).toBe(1);
    expect(json.row_counts.marks).toBe(1);
    expect(json.row_counts.attendance).toBe(1);
    expect(json.row_counts.invoices).toBe(1);
    expect(json.row_counts.payments).toBe(1);
    expect(json.row_counts.boarding).toBe(1);
    expect(json.row_counts.exeats).toBe(1);
    expect(json.row_counts.library_loans).toBe(1);
    expect(json.sections.learners!.some((r) => r.admission_no === "ADM-1883-1")).toBe(true);
    expect(json.sections.learners!.some((r) => String(r.full_name).includes("TenantB"))).toBe(false);

    // 3. Flattened CSV with formula neutralization
    const csvRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/reports/export?kind=full_school&format=csv`,
      headers: hA(),
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.body).toContain("Section,Record,Fields");
    expect(csvRes.body).toContain("Amina Export");
    expect(csvRes.body).not.toContain("TenantB Confidential Learner");

    // 4. Multi-section DOCX
    const docxRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/reports/export?kind=full_school&format=docx`,
      headers: hA(),
    });
    expect(docxRes.statusCode).toBe(200);
    const docxEntries = parseZipEntries(docxRes.rawPayload);
    const docXml = docxEntries.get("word/document.xml")!.toString("utf8");
    expect(docXml).toContain("Full School Data Export");
    expect(docXml).toContain("Learners (2)");
    expect(docXml).not.toContain("TenantB Confidential Learner");
  });

  it("runs async full_school XLSX export via figbloom_worker with strict RLS", async () => {
    const mockStorage = new InMemoryStorageProvider();
    setStorageProviderForTesting(mockStorage);

    const createRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/reports/exports`,
      headers: hA(),
      payload: { dataset: "full_school", format: "xlsx" },
    });
    expect(createRes.statusCode, JSON.stringify(createRes.json())).toBe(202);
    const exportId = createRes.json().export_job.id as string;

    const handlers = workerHandlers(mpesaProviderFromConfig(ctx.app.appConfig), { storageProvider: mockStorage });
    const outcome = await runCycle(workerPool, { workerName: "test-full-export-1883", leaseSeconds: 60, handlers });
    if (outcome !== "succeeded") {
      const errRow = await ctx.pool.query<{ status: string; last_error_code: string | null }>(
        `SELECT status, last_error_code FROM jobs WHERE tenant_id = $1 ORDER BY enqueued_at DESC LIMIT 1`,
        [ids.tenantA],
      );
      expect(outcome, JSON.stringify(errRow.rows[0])).toBe("succeeded");
    }

    const statusRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/reports/exports/${exportId}`,
      headers: hA(),
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().export_job.status).toBe("completed");
    expect(statusRes.json().export_job.row_count).toBeGreaterThan(20);
    expect(mockStorage.store.size).toBe(1);
    // The worker's storage role may write under tenants/<tenant>/ only; the archive must land there.
    expect([...mockStorage.store.keys()][0]).toMatch(new RegExp(`^tenants/${ids.tenantA}/`));
    const storedEntries = parseZipEntries([...mockStorage.store.values()][0]!.body);
    expect(storedEntries.has("xl/worksheets/sheet16.xml")).toBe(true);
    expect(storedEntries.get("xl/workbook.xml")!.toString("utf8")).toContain('name="Library Loans"');
  });

  it("enforces duplicate and Idempotency-Key guards on POST /finance/arrears/import", async () => {
    await reauth(adminAToken, ids.tenantA);
    const key = `arrears-key-${randomUUID()}`;
    const payload = {
      term_id: termA,
      due_on: "2026-04-01",
      reason: "Opening balance 2025",
      items: [
        { admission_no: "ADM-1883-1", amount_minor: 200000 },
        { admission_no: "ADM-1883-1", amount_minor: 200000 }, // duplicate in same batch
      ],
    };

    // 1. First import: 1 imported, 1 duplicate skipped
    const first = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/finance/arrears/import`,
      headers: { ...hA(), "idempotency-key": key },
      payload,
    });
    expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
    expect(first.json().imported).toBe(1);
    expect(first.json().skipped).toBe(1);
    expect(first.json().skipped_items[0].reason).toMatch(/duplicate/i);
    const chargeId = first.json().items[0].charge_id as string;

    // 2. Replay with same Idempotency-Key: replayed header set, no new charge
    const replay = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/finance/arrears/import`,
      headers: { ...hA(), "idempotency-key": key },
      payload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json().imported).toBe(1);
    expect(replay.json().items[0].charge_id).toBe(chargeId);

    // 3. Reusing the same Idempotency-Key with a different body -> 422 idempotency_key_reused
    const reused = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/finance/arrears/import`,
      headers: { ...hA(), "idempotency-key": key },
      payload: { ...payload, items: [{ admission_no: "ADM-1883-1", amount_minor: 300000 }] },
    });
    expect(reused.statusCode).toBe(422);
    expect(reused.json().error.code).toBe("idempotency_key_reused");

    // 4. Repeat without Idempotency-Key -> skipped as already imported, charges_minor unchanged
    const repeat = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/finance/arrears/import`,
      headers: hA(),
      payload: { ...payload, items: [{ admission_no: "ADM-1883-1", amount_minor: 200000 }] },
    });
    expect(repeat.statusCode).toBe(201);
    expect(repeat.json().imported).toBe(0);
    expect(repeat.json().skipped).toBe(1);
    expect(repeat.json().skipped_items[0].reason).toMatch(/already imported/i);

    const invCheck = await ctx.pool.query<{ charges_minor: string }>(
      `SELECT charges_minor::text FROM finance_invoices WHERE tenant_id = $1 AND id = $2`,
      [ids.tenantA, invoiceA],
    );
    expect(Number(invCheck.rows[0]?.charges_minor)).toBe(200000);

    // 5. Voiding the imported charge allows importing the row again
    await ctx.pool.query(
      `UPDATE finance_charges SET voided_at = now(), voided_by = $2, void_reason = 'Re-import test' WHERE id = $1`,
      [chargeId, ids.adminA],
    );
    const reimport = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/finance/arrears/import`,
      headers: hA(),
      payload: { ...payload, items: [{ admission_no: "ADM-1883-1", amount_minor: 200000 }] },
    });
    expect(reimport.statusCode).toBe(201);
    expect(reimport.json().imported).toBe(1);
  });

  it("enforces retention policies (visitor purge, departed-learner anonymisation, attendance prune) only when enabled", async () => {
    // Seed old records in Tenant A (and an old departed learner in Tenant B which has auto_archive_enabled = false)
    // gate_visits_stamp() sets arrived_at := now() on INSERT and freezes arrived_at on UPDATE,
    // so temporarily disable only that trigger to seed aged fixture rows.
    const oldVisitA = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO gate_visits (tenant_id, visitor_name, purpose, host_kind, status, recorded_by)
         VALUES ($1, 'Old Visitor', 'Delivery', 'office', 'at_reception', $2)
         RETURNING id`,
        [ids.tenantA, ids.adminA],
      )
    ).rows[0]!.id;
    const activeVisitA = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO gate_visits (tenant_id, visitor_name, purpose, host_kind, status, recorded_by)
         VALUES ($1, 'Active Visitor', 'Meeting', 'office', 'at_reception', $2)
         RETURNING id`,
        [ids.tenantA, ids.adminA],
      )
    ).rows[0]!.id;
    await ctx.pool.query(`ALTER TABLE gate_visits DISABLE TRIGGER gate_visits_stamp`);
    try {
      await ctx.pool.query(
        `UPDATE gate_visits SET arrived_at = now() - interval '60 days', status = 'left', left_at = now() - interval '59 days' WHERE id = $1`,
        [oldVisitA],
      );
      await ctx.pool.query(
        `UPDATE gate_visits SET arrived_at = now() - interval '60 days' WHERE id = $1`,
        [activeVisitA],
      );
    } finally {
      await ctx.pool.query(`ALTER TABLE gate_visits ENABLE TRIGGER gate_visits_stamp`);
    }

    const oldLearnerA = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO learners (tenant_id, admission_no, full_name, gender, date_of_birth, home_address, upi_no, birth_cert_no, active, archived_at, departure_reason)
         VALUES ($1, 'OLD-DEP-1', 'Departed Learner', 'male', '2010-01-01', '123 Old Rd', 'UPI-OLD', 'BC-OLD', false, now() - interval '2000 days', 'graduated')
         RETURNING id`,
        [ids.tenantA],
      )
    ).rows[0]!.id;
    await ctx.pool.query(
      `INSERT INTO learner_bio_requests (tenant_id, learner_id, requested_by, changes, status)
       VALUES ($1, $2, $3, '{"home_address":"456 New Rd"}'::jsonb, 'pending')`,
      [ids.tenantA, oldLearnerA, ids.adminA],
    );
    await ctx.pool.query(
      `INSERT INTO learner_exeats (tenant_id, learner_id, reason, destination, guardian_contact, departure_at, expected_return_at, status, requested_by)
       VALUES ($1, $2, 'Family event', 'Kisumu Home', '+254711000111', now() - interval '2000 days', now() - interval '1999 days', 'returned', $3)`,
      [ids.tenantA, oldLearnerA, ids.adminA],
    );
    const oldYearId = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current)
         VALUES ($1, '2025', current_date - 500, current_date - 150, false)
         RETURNING id`,
        [ids.tenantA],
      )
    ).rows[0]!.id;
    const oldTermId = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current)
         VALUES ($1, $2, 1, 'Old Term', current_date - 430, current_date - 370, false)
         RETURNING id`,
        [ids.tenantA, oldYearId],
      )
    ).rows[0]!.id;
    const oldAttA = (
      await ctx.pool.query<{ id: string }>(
        `INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark)
         VALUES ($1, $2, $3, $4, $5, current_date - 400, 'present')
         RETURNING id`,
        [ids.tenantA, oldLearnerA, classA, oldTermId, ids.adminA],
      )
    ).rows[0]!.id;
    await ctx.pool.query(
      `UPDATE learners SET active = false, archived_at = now() - interval '2000 days', departure_reason = 'left' WHERE id = $1`,
      [learnerB],
    );

    // 1. figbloom_app cannot call worker_enforce_retention_policies
    await expect(
      ctx.runtimePool.query(`SELECT public.worker_enforce_retention_policies(100)`),
    ).rejects.toMatchObject({ code: "42501" });

    // 2. While auto_archive_enabled = false, nothing is purged or anonymised
    const disabledRes = await workerPool.query<{ r: Record<string, unknown> }>(
      `SELECT public.worker_enforce_retention_policies(100) AS r`,
    );
    expect(disabledRes.rows[0]?.r).toMatchObject({
      skipped: false,
      visitor_logs_purged: 0,
      learners_anonymized: 0,
      attendance_rows_purged: 0,
      afternoon_attendance_rows_purged: 0,
    });

    // 3. Enable auto_archive_enabled for Tenant A only
    await reauth(adminAToken, ids.tenantA);
    const enableRes = await ctx.app.inject({
      method: "PUT",
      url: `/v1/tenants/${ids.tenantA}/retention-policy`,
      headers: hA(),
      payload: {
        audit_retention_days: 2555,
        attendance_retention_days: 365,
        finance_retention_days: 2555,
        learner_records_retention_days: 1825,
        visitor_log_retention_days: 30,
        auto_archive_enabled: true,
      },
    });
    expect(enableRes.statusCode).toBe(200);

    const enabledRes = await workerPool.query<{ r: Record<string, unknown> }>(
      `SELECT public.worker_enforce_retention_policies(100) AS r`,
    );
    expect(enabledRes.rows[0]?.r).toMatchObject({
      skipped: false,
      visitor_logs_purged: 1,
      learners_anonymized: 1,
      attendance_rows_purged: 1,
      afternoon_attendance_rows_purged: 0,
    });

    // Verify visitor logs: old left purged, active kept
    expect((await ctx.pool.query(`SELECT id FROM gate_visits WHERE id = $1`, [oldVisitA])).rowCount).toBe(0);
    expect((await ctx.pool.query(`SELECT id FROM gate_visits WHERE id = $1`, [activeVisitA])).rowCount).toBe(1);

    // Verify learner anonymisation + bio request deletion + exeat redaction
    const anonRow = (
      await ctx.pool.query<{
        full_name: string;
        admission_no: string;
        date_of_birth: string | null;
        home_address: string | null;
        upi_no: string | null;
        birth_cert_no: string | null;
        anonymized_at: Date | null;
      }>(
        `SELECT full_name, admission_no, date_of_birth::text, home_address, upi_no, birth_cert_no, anonymized_at
           FROM learners WHERE id = $1`,
        [oldLearnerA],
      )
    ).rows[0]!;
    expect(anonRow.full_name).toMatch(/^Anonymized learner /);
    expect(anonRow.admission_no).toMatch(/^ANON-/);
    expect(anonRow.date_of_birth).toBeNull();
    expect(anonRow.home_address).toBeNull();
    expect(anonRow.upi_no).toBeNull();
    expect(anonRow.birth_cert_no).toBeNull();
    expect(anonRow.anonymized_at).not.toBeNull();
    expect((await ctx.pool.query(`SELECT id FROM learner_bio_requests WHERE learner_id = $1`, [oldLearnerA])).rowCount).toBe(0);
    const exeatRow = (
      await ctx.pool.query<{ reason: string; destination: string; guardian_contact: string | null }>(
        `SELECT reason, destination, guardian_contact FROM learner_exeats WHERE learner_id = $1`,
        [oldLearnerA],
      )
    ).rows[0]!;
    expect(exeatRow).toEqual({ reason: "Redacted", destination: "Redacted", guardian_contact: null });

    // Restoring an anonymised learner is refused (409)
    const restoreRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/learners/${oldLearnerA}/restore`,
      headers: hA(),
    });
    expect(restoreRes.statusCode).toBe(409);

    // Attendance older than window purged; recent kept; tenant B untouched; finance preserved
    expect((await ctx.pool.query(`SELECT id FROM attendance WHERE id = $1`, [oldAttA])).rowCount).toBe(0);
    expect((await ctx.pool.query(`SELECT id FROM attendance WHERE tenant_id = $1 AND learner_id = $2`, [ids.tenantA, learnerA])).rowCount).toBe(1);
    expect((await ctx.pool.query(`SELECT anonymized_at FROM learners WHERE id = $1`, [learnerB])).rows[0]?.anonymized_at).toBeNull();
    expect((await ctx.pool.query(`SELECT id FROM finance_invoices WHERE id = $1`, [invoiceA])).rowCount).toBe(1);
    expect(learnerFormula).toBeTruthy();
  });

  it("exports an absent mark as a blank score plus its absence reason (never 0) and audits a synchronous download", async () => {
    const lr = await ctx.pool.query<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender)
       VALUES ($1, 'ADM-1883-ABS', 'Absent Marks Learner', 'male')
       RETURNING id`,
      [ids.tenantA],
    );
    const ar = await ctx.pool.query<{ id: string }>(
      `INSERT INTO assessments (tenant_id, class_id, subject_id, term_id, title, kind, max_score, status)
       VALUES ($1, $2, $3, $4, 'Absence Test', 'exam', 50, 'draft')
       RETURNING id`,
      [ids.tenantA, classA, subjectA, termA],
    );
    await ctx.pool.query(
      `INSERT INTO mark_entries (tenant_id, assessment_id, learner_id, score, absence)
       VALUES ($1, $2, $3, NULL, 'missed')`,
      [ids.tenantA, ar.rows[0]!.id, lr.rows[0]!.id],
    );
    const before = await ctx.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM security_audit_events
        WHERE tenant_id = $1 AND event_type = 'reporting.export.requested' AND detail->>'mode' = 'sync'`,
      [ids.tenantA],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/reports/export?kind=full_school&format=json`,
      headers: hA(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const marks = (res.json() as { sections: { marks: Array<Record<string, unknown>> } }).sections.marks;
    const absent = marks.find((m) => m.admission_no === "ADM-1883-ABS");
    expect(absent).toBeTruthy();
    expect(absent!.score).toBe("");
    expect(absent!.absence).toBe("missed");
    const scored = marks.find((m) => m.admission_no === "ADM-1883-1");
    expect(scored!.score).toBe(88);
    expect(scored!.absence).toBe("");

    const after = await ctx.pool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM security_audit_events
        WHERE tenant_id = $1 AND event_type = 'reporting.export.requested' AND detail->>'mode' = 'sync'
        ORDER BY occurred_at DESC, id DESC`,
      [ids.tenantA],
    );
    expect(after.rowCount).toBe(before.rows[0]!.n + 1);
    expect(after.rows[0]!.detail).toMatchObject({ dataset: "full_school", format: "json", mode: "sync" });
    expect(JSON.stringify(after.rows[0]!.detail)).not.toContain("Absent Marks Learner");
  });
});
