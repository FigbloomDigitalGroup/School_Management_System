import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { CURRENCY, toMinor } from "../../modules/finance/money.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { mayAdminister, requirePermission } from "../../modules/rbac/authorize.js";
import { conflict, forbidden, notFound, validationError } from "../errors.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { calendarDateString } from "../schemas.js";
import { parseOrThrow } from "../validation.js";

const MinorMax = 100_000_000_000;

export type ExeatStatus = "requested" | "approved" | "rejected" | "out" | "returned" | "cancelled";

const EXEAT_TRANSITIONS: Record<ExeatStatus, readonly ExeatStatus[]> = {
  requested: ["approved", "rejected", "cancelled"],
  approved: ["out", "cancelled"],
  rejected: [],
  out: ["returned"],
  returned: [],
  cancelled: [],
};

/** Pure helper checked by unit tests: validates exeat workflow state transitions. */
export function canTransitionExeat(from: ExeatStatus, to: ExeatStatus): boolean {
  return EXEAT_TRANSITIONS[from].includes(to);
}

/** Pure helper: converts unpaid balance in minor units into a carry-forward whole-shilling amount (0 if < 100). */
export function wholeShillingArrearsMinor(totalMinor: number, paidMinor: number): number {
  const unpaid = Math.max(0, totalMinor - paidMinor);
  const whole = Math.floor(unpaid / 100) * 100;
  return whole >= 100 ? Math.min(whole, MinorMax) : 0;
}

/** Exported: the route is under /finance, so it is part of the Stage 11 finance contract (FINANCE_REQUEST_SCHEMAS). */
export const CarryForwardBody = z.strictObject({
  source_term_id: z.guid(),
  target_term_id: z.guid(),
  due_on: calendarDateString,
  reason: z.string().min(1).max(200).optional(),
});

/** Exported: the route is under /finance, so it is part of the Stage 11 finance contract (FINANCE_REQUEST_SCHEMAS). */
export const ArrearsImportBody = z.strictObject({
  term_id: z.guid(),
  due_on: calendarDateString,
  reason: z.string().trim().min(1).max(200).optional(),
  items: z
    .array(
      z.strictObject({
        learner_id: z.guid().optional(),
        admission_no: z.string().trim().min(1).max(64).optional(),
        amount_minor: z.number().int().positive().max(MinorMax),
        reason: z.string().trim().min(1).max(200).optional(),
      }),
    )
    .min(1)
    .max(200),
});

const NemisPatchBody = z
  .strictObject({
    upi_no: z.string().trim().min(1).max(20).nullable().optional(),
    birth_cert_no: z.string().trim().min(1).max(30).nullable().optional(),
    mark_synced: z.boolean().optional(),
  })
  .refine((v) => v.upi_no !== undefined || v.birth_cert_no !== undefined || v.mark_synced !== undefined, {
    message: "Provide upi_no, birth_cert_no, or mark_synced",
  });

const ExeatCreateBody = z.strictObject({
  learner_id: z.guid(),
  reason: z.string().trim().min(2).max(300),
  destination: z.string().trim().min(2).max(200),
  guardian_contact: z.string().trim().min(1).max(60).nullable().optional(),
  departure_at: z.string().datetime(),
  expected_return_at: z.string().datetime(),
});

const ExeatPatchBody = z.strictObject({
  status: z.enum(["approved", "rejected", "out", "returned", "cancelled"]),
  decision_note: z.string().trim().min(1).max(300).nullable().optional(),
});

const BookCreateBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  accession_code: z.string().trim().min(1).max(60),
  isbn: z.string().trim().min(1).max(32).nullable().optional(),
  author: z.string().trim().min(1).max(120).nullable().optional(),
  category: z.string().trim().min(1).max(80).nullable().optional(),
  shelf_location: z.string().trim().min(1).max(60).nullable().optional(),
  copies_total: z.number().int().min(1).max(10_000).default(1),
});

const LoanCreateBody = z
  .strictObject({
    book_id: z.guid(),
    learner_id: z.guid().nullable().optional(),
    staff_user_id: z.guid().nullable().optional(),
    due_at: z.string().datetime(),
  })
  .refine((v) => Boolean(v.learner_id) !== Boolean(v.staff_user_id), {
    message: "Specify exactly one borrower: learner_id or staff_user_id",
  });

const LoanReturnBody = z.strictObject({
  outcome: z.enum(["returned", "lost"]).default("returned"),
  condition_note: z.string().trim().min(1).max(300).nullable().optional(),
});

const HouseCreateBody = z.strictObject({
  name: z.string().trim().min(1).max(120),
  gender: z.enum(["mixed", "boys", "girls"]).default("mixed"),
  capacity: z.number().int().min(1).max(5_000),
  patron_user_id: z.guid().nullable().optional(),
});

const AllocationCreateBody = z.strictObject({
  house_id: z.guid(),
  learner_id: z.guid(),
  academic_year_id: z.guid().nullable().optional(),
  bed_label: z.string().trim().min(1).max(60),
  notes: z.string().trim().min(1).max(300).nullable().optional(),
});

const AllocationVacateBody = z.strictObject({
  notes: z.string().trim().min(1).max(300).nullable().optional(),
});

export const DEFAULT_RETENTION_POLICY = {
  audit_retention_days: 2555,
  attendance_retention_days: 2555,
  finance_retention_days: 2555,
  learner_records_retention_days: 3650,
  visitor_log_retention_days: 365,
  auto_archive_enabled: false,
} as const;

const RetentionPolicyBody = z.strictObject({
  audit_retention_days: z.number().int().min(365).max(3650),
  attendance_retention_days: z.number().int().min(365).max(3650),
  finance_retention_days: z.number().int().min(1825).max(3650),
  learner_records_retention_days: z.number().int().min(1825).max(7300),
  visitor_log_retention_days: z.number().int().min(30).max(1825),
  auto_archive_enabled: z.boolean(),
});

/**
 * Registers Phase 3 FIG-1883 school operations routes: arrears carry-forward, NEMIS export/update,
 * learner exeats, library catalog/loans, boarding houses/allocations, and data retention policy.
 */
export async function registerSchoolOperationsRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  // ---------------------------------------------------------------- finance: arrears carry-forward
  app.post("/v1/tenants/:tenantId/finance/arrears/carry-forward", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(CarryForwardBody, request.body, "source_term_id, target_term_id and due_on are required");
    if (body.source_term_id === body.target_term_id) {
      throw validationError("source_term_id and target_term_id must differ");
    }
    const reason = (body.reason ?? "Arrears carried forward").trim();

    const result = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.finance.administer", { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);

      const terms = await tx.query<{ id: string }>(
        `SELECT id FROM academic_terms WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [tenantId, [body.source_term_id, body.target_term_id]],
      );
      if (terms.rows.length !== 2) throw notFound("Source or target term not found");

      const sourceInvoices = await tx.query<{
        id: string;
        learner_id: string;
        total_minor: string;
        paid_minor: string;
      }>(
        `SELECT i.id, i.learner_id, i.total_minor, i.paid_minor
           FROM finance_invoices i
           JOIN learners l ON l.tenant_id = i.tenant_id AND l.id = i.learner_id
          WHERE i.tenant_id = $1
            AND i.term_id = $2
            AND i.voided_at IS NULL
            AND l.active = true
            AND l.archived_at IS NULL
            AND i.total_minor > i.paid_minor
          ORDER BY i.created_at, i.id
          FOR UPDATE OF i`,
        [tenantId, body.source_term_id],
      );

      let created = 0;
      let skipped = 0;
      let totalCarriedMinor = 0;
      const items: Array<{ source_invoice_id: string; target_invoice_id: string; learner_id: string; amount_minor: number }> = [];

      for (const src of sourceInvoices.rows) {
        const carryMinor = wholeShillingArrearsMinor(toMinor(src.total_minor), toMinor(src.paid_minor));
        if (carryMinor <= 0) {
          skipped++;
          continue;
        }
        const already = await tx.query<{ id: string }>(
          `SELECT id FROM finance_arrears_carry_forwards
            WHERE tenant_id = $1 AND source_invoice_id = $2 AND target_term_id = $3
            LIMIT 1`,
          [tenantId, src.id, body.target_term_id],
        );
        if (already.rows[0]) {
          skipped++;
          continue;
        }

        const existingTarget = await tx.query<{ id: string }>(
          `SELECT id FROM finance_invoices
            WHERE tenant_id = $1 AND learner_id = $2 AND term_id = $3 AND voided_at IS NULL
            LIMIT 1 FOR UPDATE`,
          [tenantId, src.learner_id, body.target_term_id],
        );
        let targetInvoiceId = existingTarget.rows[0]?.id;
        if (!targetInvoiceId) {
          const inserted = await tx.query<{ id: string }>(
            `INSERT INTO finance_invoices (tenant_id, learner_id, term_id, currency, due_on, created_by)
             VALUES ($1, $2, $3, $4, $5::date, $6)
             RETURNING id`,
            [tenantId, src.learner_id, body.target_term_id, CURRENCY, body.due_on, auth.user.id],
          );
          targetInvoiceId = inserted.rows[0]!.id;
        }

        const charge = await tx.query<{ id: string }>(
          `INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [tenantId, targetInvoiceId, carryMinor, reason, auth.user.id],
        );

        await tx.query(
          `INSERT INTO finance_arrears_carry_forwards
             (tenant_id, source_invoice_id, source_term_id, target_invoice_id, target_term_id, charge_id, learner_id, amount_minor, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [tenantId, src.id, body.source_term_id, targetInvoiceId, body.target_term_id, charge.rows[0]!.id, src.learner_id, carryMinor, auth.user.id],
        );

        created++;
        totalCarriedMinor += carryMinor;
        items.push({ source_invoice_id: src.id, target_invoice_id: targetInvoiceId, learner_id: src.learner_id, amount_minor: carryMinor });
      }

      await recordSecurityEvent(tx, {
        eventType: "finance.arrears.carried_forward",
        actorUserId: auth.user.id,
        tenantId,
        detail: {
          sourceTermId: body.source_term_id,
          targetTermId: body.target_term_id,
          created,
          skipped,
          totalMinor: totalCarriedMinor,
        },
        ip,
      });

      return { created, skipped, total_minor: totalCarriedMinor, items };
    });

    return reply.status(201).send(result);
  });

  // ---------------------------------------------------------------- finance: arrears bulk import
  app.post("/v1/tenants/:tenantId/finance/arrears/import", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const idempotencyKey = parseIdempotencyKey(request.headers["idempotency-key"]);
    const body = parseOrThrow(ArrearsImportBody, request.body, "term_id, due_on and items (1 to 200) are required");
    for (const item of body.items) {
      if (!item.learner_id && !item.admission_no) {
        throw validationError("Each item must specify learner_id or admission_no");
      }
    }
    const defaultReason = (body.reason ?? "Opening arrears balance").trim();

    const out = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.finance.administer", { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);

      return runIdempotent(tx, {
        key: idempotencyKey,
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/finance/arrears/import",
        fingerprintInput: { tenantId, body },
        status: 201,
        execute: async () => {
          const term = await tx.query<{ id: string }>(
            `SELECT id FROM academic_terms WHERE tenant_id = $1 AND id = $2`,
            [tenantId, body.term_id],
          );
          if (!term.rows[0]) throw notFound("Term not found");

          // Serialise imports for one school and term so two concurrent identical uploads cannot both pass
          // the duplicate check below (each would otherwise not see the other's uncommitted rows).
          await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [`arrears-import:${tenantId}:${body.term_id}`]);

          const batchId = randomUUID();
          const seenInBatch = new Set<string>();
          let imported = 0;
          let totalMinor = 0;
          const items: Array<{ learner_id: string; invoice_id: string; charge_id: string; amount_minor: number }> = [];
          const skipped_items: Array<{ index: number; reference: string; reason: string }> = [];

          for (const [index, item] of body.items.entries()) {
            const learnerRow = item.learner_id
              ? await tx.query<{ id: string }>(
                  `SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true AND archived_at IS NULL`,
                  [tenantId, item.learner_id],
                )
              : await tx.query<{ id: string }>(
                  `SELECT id FROM learners WHERE tenant_id = $1 AND lower(admission_no) = lower($2) AND active = true AND archived_at IS NULL`,
                  [tenantId, item.admission_no],
                );
            const learnerId = learnerRow.rows[0]?.id;
            const reference = item.learner_id ?? item.admission_no ?? "";
            if (!learnerId) {
              skipped_items.push({ index, reference, reason: "Active learner not found" });
              continue;
            }

            const itemReason = (item.reason ?? defaultReason).trim();
            const dedupeKey = `${learnerId}|${item.amount_minor}|${itemReason.toLowerCase()}`;
            if (seenInBatch.has(dedupeKey)) {
              skipped_items.push({ index, reference, reason: "Duplicate arrears row in this batch" });
              continue;
            }

            const existingTarget = await tx.query<{ id: string }>(
              `SELECT id FROM finance_invoices
                WHERE tenant_id = $1 AND learner_id = $2 AND term_id = $3 AND voided_at IS NULL
                LIMIT 1 FOR UPDATE`,
              [tenantId, learnerId, body.term_id],
            );
            let invoiceId = existingTarget.rows[0]?.id;
            if (!invoiceId) {
              const inserted = await tx.query<{ id: string }>(
                `INSERT INTO finance_invoices (tenant_id, learner_id, term_id, currency, due_on, created_by)
                 VALUES ($1, $2, $3, $4, $5::date, $6)
                 RETURNING id`,
                [tenantId, learnerId, body.term_id, CURRENCY, body.due_on, auth.user.id],
              );
              invoiceId = inserted.rows[0]!.id;
            }

            const already = await tx.query<{ id: string }>(
              `SELECT ai.id
                 FROM finance_arrears_imports ai
                 JOIN finance_charges c ON c.id = ai.charge_id AND c.tenant_id = ai.tenant_id
                WHERE ai.tenant_id = $1
                  AND ai.term_id = $2
                  AND ai.learner_id = $3
                  AND ai.amount_minor = $4
                  AND lower(btrim(ai.reason)) = lower(btrim($5))
                  AND c.voided_at IS NULL
                LIMIT 1`,
              [tenantId, body.term_id, learnerId, item.amount_minor, itemReason],
            );
            if (already.rows[0]) {
              seenInBatch.add(dedupeKey);
              skipped_items.push({
                index,
                reference,
                reason: "Duplicate arrears already imported for this learner in this term",
              });
              continue;
            }

            const charge = await tx.query<{ id: string }>(
              `INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by)
               VALUES ($1, $2, $3, $4, $5)
               RETURNING id`,
              [tenantId, invoiceId, item.amount_minor, itemReason, auth.user.id],
            );
            const chargeId = charge.rows[0]!.id;

            await tx.query(
              `INSERT INTO finance_arrears_imports
                 (tenant_id, batch_id, term_id, learner_id, invoice_id, charge_id, amount_minor, reason, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [tenantId, batchId, body.term_id, learnerId, invoiceId, chargeId, item.amount_minor, itemReason, auth.user.id],
            );

            seenInBatch.add(dedupeKey);
            imported++;
            totalMinor += item.amount_minor;
            items.push({ learner_id: learnerId, invoice_id: invoiceId, charge_id: chargeId, amount_minor: item.amount_minor });
          }

          await recordSecurityEvent(tx, {
            eventType: "finance.arrears.imported",
            actorUserId: auth.user.id,
            tenantId,
            detail: {
              batchId,
              termId: body.term_id,
              imported,
              skipped: skipped_items.length,
              totalMinor,
            },
            ip,
          });

          return {
            value: { imported, skipped: skipped_items.length, total_minor: totalMinor, items, skipped_items },
            resourceType: "finance_arrears_import_batch",
            resourceId: batchId,
          };
        },
        replay: async (_resourceType, resourceId) => {
          const rows = await tx.query<{
            learner_id: string;
            invoice_id: string;
            charge_id: string;
            amount_minor: string;
          }>(
            `SELECT learner_id, invoice_id, charge_id, amount_minor::text
               FROM finance_arrears_imports
              WHERE tenant_id = $1 AND batch_id = $2
              ORDER BY created_at ASC, id ASC`,
            [tenantId, resourceId],
          );
          const items = rows.rows.map((r) => ({
            learner_id: r.learner_id,
            invoice_id: r.invoice_id,
            charge_id: r.charge_id,
            amount_minor: toMinor(r.amount_minor),
          }));
          const totalMinor = items.reduce((sum, item) => sum + item.amount_minor, 0);
          return { imported: items.length, skipped: 0, total_minor: totalMinor, items, skipped_items: [] };
        },
      });
    });

    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // ---------------------------------------------------------------- learners: NEMIS export & identifier sync
  app.get("/v1/tenants/:tenantId/learners/nemis-export", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.read", { ip, deferAudit: true });
      const rows = await tx.query<{
        id: string;
        admission_no: string;
        full_name: string;
        gender: string;
        date_of_birth: string | null;
        upi_no: string | null;
        birth_cert_no: string | null;
        nemis_synced_at: Date | null;
      }>(
        `SELECT id, admission_no, full_name, gender, date_of_birth::text AS date_of_birth,
                upi_no, birth_cert_no, nemis_synced_at
           FROM learners
          WHERE tenant_id = $1 AND active = true AND archived_at IS NULL
          ORDER BY admission_no, full_name`,
        [tenantId],
      );
      return {
        items: rows.rows.map((r) => ({
          id: r.id,
          admission_no: r.admission_no,
          full_name: r.full_name,
          gender: r.gender,
          date_of_birth: r.date_of_birth,
          upi_no: r.upi_no,
          birth_cert_no: r.birth_cert_no,
          nemis_synced_at: r.nemis_synced_at ? r.nemis_synced_at.toISOString() : null,
        })),
      };
    });
  });

  app.patch("/v1/tenants/:tenantId/learners/:learnerId/nemis", async (request) => {
    const { tenantId, learnerId } = request.params as { tenantId: string; learnerId: string };
    assertUuid(learnerId, "learnerId");
    const body = parseOrThrow(NemisPatchBody, request.body, "Invalid NEMIS update payload");

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.write", { ip, deferAudit: true });
      const cur = await tx.query<{ id: string; upi_no: string | null; birth_cert_no: string | null; nemis_synced_at: Date | null }>(
        `SELECT id, upi_no, birth_cert_no, nemis_synced_at FROM learners WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, learnerId],
      );
      const row = cur.rows[0];
      if (!row) throw notFound("Learner not found");

      const nextUpi = body.upi_no !== undefined ? body.upi_no : row.upi_no;
      const nextBirthCert = body.birth_cert_no !== undefined ? body.birth_cert_no : row.birth_cert_no;
      const syncStamp = body.mark_synced ? new Date() : row.nemis_synced_at;

      const updated = await tx.query<{
        id: string;
        admission_no: string;
        full_name: string;
        upi_no: string | null;
        birth_cert_no: string | null;
        nemis_synced_at: Date | null;
      }>(
        `UPDATE learners
            SET upi_no = $3,
                birth_cert_no = $4,
                nemis_synced_at = $5
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, admission_no, full_name, upi_no, birth_cert_no, nemis_synced_at`,
        [tenantId, learnerId, nextUpi, nextBirthCert, syncStamp],
      );

      await recordSecurityEvent(tx, {
        eventType: "learner.nemis.updated",
        actorUserId: auth.user.id,
        tenantId,
        detail: { learnerId, hasUpi: Boolean(nextUpi), markedSynced: Boolean(body.mark_synced) },
        ip,
      });

      const out = updated.rows[0]!;
      return {
        learner: {
          id: out.id,
          admission_no: out.admission_no,
          full_name: out.full_name,
          upi_no: out.upi_no,
          birth_cert_no: out.birth_cert_no,
          nemis_synced_at: out.nemis_synced_at ? out.nemis_synced_at.toISOString() : null,
        },
      };
    });
  });

  // ---------------------------------------------------------------- exeats
  app.get("/v1/tenants/:tenantId/exeats", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const q = (request.query ?? {}) as Record<string, unknown>;
    const statusFilter = typeof q.status === "string" && q.status.trim() ? q.status.trim() : null;

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.read", { ip, deferAudit: true });
      const params: unknown[] = [tenantId];
      let filterSql = "";
      if (statusFilter) {
        params.push(statusFilter);
        filterSql = ` AND e.status = $${params.length}`;
      }
      const rows = await tx.query<{
        id: string;
        learner_id: string;
        learner_name: string;
        reason: string;
        destination: string;
        guardian_contact: string | null;
        departure_at: Date;
        expected_return_at: Date;
        returned_at: Date | null;
        status: ExeatStatus;
        decision_note: string | null;
        created_at: Date;
      }>(
        `SELECT e.id, e.learner_id, l.full_name AS learner_name, e.reason, e.destination, e.guardian_contact,
                e.departure_at, e.expected_return_at, e.returned_at, e.status, e.decision_note, e.created_at
           FROM learner_exeats e
           JOIN learners l ON l.tenant_id = e.tenant_id AND l.id = e.learner_id
          WHERE e.tenant_id = $1${filterSql}
          ORDER BY e.departure_at DESC, e.created_at DESC
          LIMIT 200`,
        params,
      );
      return {
        items: rows.rows.map((r) => ({
          id: r.id,
          learner_id: r.learner_id,
          learner_name: r.learner_name,
          reason: r.reason,
          destination: r.destination,
          guardian_contact: r.guardian_contact,
          departure_at: r.departure_at.toISOString(),
          expected_return_at: r.expected_return_at.toISOString(),
          returned_at: r.returned_at ? r.returned_at.toISOString() : null,
          status: r.status,
          decision_note: r.decision_note,
          created_at: r.created_at.toISOString(),
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/exeats", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(ExeatCreateBody, request.body, "learner_id, reason, destination, departure_at and expected_return_at are required");
    if (new Date(body.expected_return_at).getTime() < new Date(body.departure_at).getTime()) {
      throw validationError("expected_return_at must be on or after departure_at");
    }

    const created = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.write", { ip, deferAudit: true });
      const learner = await tx.query<{ id: string }>(
        `SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true`,
        [tenantId, body.learner_id],
      );
      if (!learner.rows[0]) throw notFound("Active learner not found");

      const inserted = await tx.query<{
        id: string;
        learner_id: string;
        reason: string;
        destination: string;
        guardian_contact: string | null;
        departure_at: Date;
        expected_return_at: Date;
        status: ExeatStatus;
        created_at: Date;
      }>(
        `INSERT INTO learner_exeats
           (tenant_id, learner_id, reason, destination, guardian_contact, departure_at, expected_return_at, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8)
         RETURNING id, learner_id, reason, destination, guardian_contact, departure_at, expected_return_at, status, created_at`,
        [tenantId, body.learner_id, body.reason, body.destination, body.guardian_contact ?? null, body.departure_at, body.expected_return_at, auth.user.id],
      );

      const exeat = inserted.rows[0]!;
      await recordSecurityEvent(tx, {
        eventType: "learner.exeat.requested",
        actorUserId: auth.user.id,
        tenantId,
        detail: { exeatId: exeat.id, learnerId: body.learner_id },
        ip,
      });

      return {
        exeat: {
          id: exeat.id,
          learner_id: exeat.learner_id,
          reason: exeat.reason,
          destination: exeat.destination,
          guardian_contact: exeat.guardian_contact,
          departure_at: exeat.departure_at.toISOString(),
          expected_return_at: exeat.expected_return_at.toISOString(),
          returned_at: null,
          status: exeat.status,
          decision_note: null,
          created_at: exeat.created_at.toISOString(),
        },
      };
    });

    return reply.status(201).send(created);
  });

  app.patch("/v1/tenants/:tenantId/exeats/:exeatId", async (request) => {
    const { tenantId, exeatId } = request.params as { tenantId: string; exeatId: string };
    assertUuid(exeatId, "exeatId");
    const body = parseOrThrow(ExeatPatchBody, request.body, "Valid exeat status transition required");

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.write", { ip, deferAudit: true });
      const cur = await tx.query<{ id: string; status: ExeatStatus; decided_by: string | null; decided_at: Date | null; decision_note: string | null; returned_at: Date | null }>(
        `SELECT id, status, decided_by, decided_at, decision_note, returned_at
           FROM learner_exeats WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, exeatId],
      );
      const row = cur.rows[0];
      if (!row) throw notFound("Exeat not found");
      if (!canTransitionExeat(row.status, body.status)) {
        throw conflict(`Cannot transition exeat from ${row.status} to ${body.status}`);
      }

      const isDecision = body.status === "approved" || body.status === "rejected";
      const updated = await tx.query<{
        id: string;
        learner_id: string;
        reason: string;
        destination: string;
        guardian_contact: string | null;
        departure_at: Date;
        expected_return_at: Date;
        returned_at: Date | null;
        status: ExeatStatus;
        decision_note: string | null;
        created_at: Date;
      }>(
        `UPDATE learner_exeats
            SET status = $3,
                decided_by = $4,
                decided_at = $5,
                decision_note = $6,
                returned_at = $7,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, learner_id, reason, destination, guardian_contact, departure_at, expected_return_at, returned_at, status, decision_note, created_at`,
        [
          tenantId,
          exeatId,
          body.status,
          isDecision ? auth.user.id : row.decided_by,
          isDecision ? new Date() : row.decided_at,
          body.decision_note !== undefined ? body.decision_note : row.decision_note,
          body.status === "returned" ? new Date() : row.returned_at,
        ],
      );

      await recordSecurityEvent(tx, {
        eventType: isDecision ? "learner.exeat.decided" : "learner.exeat.status_changed",
        actorUserId: auth.user.id,
        tenantId,
        detail: { exeatId, from: row.status, to: body.status },
        ip,
      });

      const out = updated.rows[0]!;
      return {
        exeat: {
          id: out.id,
          learner_id: out.learner_id,
          reason: out.reason,
          destination: out.destination,
          guardian_contact: out.guardian_contact,
          departure_at: out.departure_at.toISOString(),
          expected_return_at: out.expected_return_at.toISOString(),
          returned_at: out.returned_at ? out.returned_at.toISOString() : null,
          status: out.status,
          decision_note: out.decision_note,
          created_at: out.created_at.toISOString(),
        },
      };
    });
  });

  // ---------------------------------------------------------------- library
  app.get("/v1/tenants/:tenantId/library/books", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      const rows = await tx.query<{
        id: string;
        isbn: string | null;
        title: string;
        author: string | null;
        category: string | null;
        accession_code: string;
        copies_total: number;
        copies_available: number;
        shelf_location: string | null;
        created_at: Date;
      }>(
        `SELECT id, isbn, title, author, category, accession_code, copies_total, copies_available, shelf_location, created_at
           FROM library_books
          WHERE tenant_id = $1 AND archived_at IS NULL
          ORDER BY lower(title), accession_code
          LIMIT 200`,
        [tenantId],
      );
      return {
        items: rows.rows.map((b) => ({
          ...b,
          created_at: b.created_at.toISOString(),
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/library/books", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(BookCreateBody, request.body, "title and accession_code are required");

    const created = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      const dup = await tx.query<{ id: string }>(
        `SELECT id FROM library_books WHERE tenant_id = $1 AND accession_code = $2 LIMIT 1`,
        [tenantId, body.accession_code],
      );
      if (dup.rows[0]) throw conflict("A book with this accession_code already exists");

      const inserted = await tx.query<{
        id: string;
        isbn: string | null;
        title: string;
        author: string | null;
        category: string | null;
        accession_code: string;
        copies_total: number;
        copies_available: number;
        shelf_location: string | null;
        created_at: Date;
      }>(
        `INSERT INTO library_books
           (tenant_id, isbn, title, author, category, accession_code, copies_total, copies_available, shelf_location)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
         RETURNING id, isbn, title, author, category, accession_code, copies_total, copies_available, shelf_location, created_at`,
        [
          tenantId,
          body.isbn ?? null,
          body.title,
          body.author ?? null,
          body.category ?? null,
          body.accession_code,
          body.copies_total,
          body.shelf_location ?? null,
        ],
      );
      const book = inserted.rows[0]!;
      await recordSecurityEvent(tx, {
        eventType: "library.book.created",
        actorUserId: auth.user.id,
        tenantId,
        detail: { bookId: book.id, copiesTotal: book.copies_total },
        ip,
      });
      return { book: { ...book, created_at: book.created_at.toISOString() } };
    });

    return reply.status(201).send(created);
  });

  app.get("/v1/tenants/:tenantId/library/loans", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      const rows = await tx.query<{
        id: string;
        book_id: string;
        book_title: string;
        accession_code: string;
        learner_id: string | null;
        staff_user_id: string | null;
        borrowed_at: Date;
        due_at: Date;
        returned_at: Date | null;
        status: "borrowed" | "returned" | "lost";
        condition_note: string | null;
      }>(
        `SELECT l.id, l.book_id, b.title AS book_title, b.accession_code, l.learner_id, l.staff_user_id,
                l.borrowed_at, l.due_at, l.returned_at, l.status, l.condition_note
           FROM library_loans l
           JOIN library_books b ON b.tenant_id = l.tenant_id AND b.id = l.book_id
          WHERE l.tenant_id = $1
          ORDER BY l.borrowed_at DESC
          LIMIT 200`,
        [tenantId],
      );
      return {
        items: rows.rows.map((r) => ({
          id: r.id,
          book_id: r.book_id,
          book_title: r.book_title,
          accession_code: r.accession_code,
          learner_id: r.learner_id,
          staff_user_id: r.staff_user_id,
          borrowed_at: r.borrowed_at.toISOString(),
          due_at: r.due_at.toISOString(),
          returned_at: r.returned_at ? r.returned_at.toISOString() : null,
          status: r.status,
          condition_note: r.condition_note,
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/library/loans", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(LoanCreateBody, request.body, "book_id, borrower and due_at are required");

    const created = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      const book = await tx.query<{ id: string; copies_available: number; archived_at: Date | null }>(
        `SELECT id, copies_available, archived_at FROM library_books WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, body.book_id],
      );
      if (!book.rows[0] || book.rows[0].archived_at) throw notFound("Library book not found");
      if (book.rows[0].copies_available <= 0) throw conflict("No copies available for this book");

      if (body.learner_id) {
        const learner = await tx.query<{ id: string }>(
          `SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true`,
          [tenantId, body.learner_id],
        );
        if (!learner.rows[0]) throw notFound("Active learner not found");
      }

      await tx.query(
        `UPDATE library_books SET copies_available = copies_available - 1, updated_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, body.book_id],
      );

      const loanRow = await tx.query<{
        id: string;
        book_id: string;
        learner_id: string | null;
        staff_user_id: string | null;
        borrowed_at: Date;
        due_at: Date;
        status: "borrowed";
      }>(
        `INSERT INTO library_loans (tenant_id, book_id, learner_id, staff_user_id, due_at, issued_by)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6)
         RETURNING id, book_id, learner_id, staff_user_id, borrowed_at, due_at, status`,
        [tenantId, body.book_id, body.learner_id ?? null, body.staff_user_id ?? null, body.due_at, auth.user.id],
      );
      const loan = loanRow.rows[0]!;
      await recordSecurityEvent(tx, {
        eventType: "library.loan.issued",
        actorUserId: auth.user.id,
        tenantId,
        detail: { loanId: loan.id, bookId: body.book_id },
        ip,
      });
      return {
        loan: {
          ...loan,
          borrowed_at: loan.borrowed_at.toISOString(),
          due_at: loan.due_at.toISOString(),
          returned_at: null,
          condition_note: null,
        },
      };
    });

    return reply.status(201).send(created);
  });

  app.post("/v1/tenants/:tenantId/library/loans/:loanId/return", async (request) => {
    const { tenantId, loanId } = request.params as { tenantId: string; loanId: string };
    assertUuid(loanId, "loanId");
    const body = parseOrThrow(LoanReturnBody, request.body ?? {}, "Invalid return payload");

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      const cur = await tx.query<{ id: string; book_id: string; status: string }>(
        `SELECT id, book_id, status FROM library_loans WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, loanId],
      );
      const row = cur.rows[0];
      if (!row) throw notFound("Library loan not found");
      if (row.status !== "borrowed") throw conflict("This library loan is already settled");

      const updated = await tx.query<{
        id: string;
        book_id: string;
        learner_id: string | null;
        staff_user_id: string | null;
        borrowed_at: Date;
        due_at: Date;
        returned_at: Date | null;
        status: "returned" | "lost";
        condition_note: string | null;
      }>(
        `UPDATE library_loans
            SET status = $3,
                returned_at = now(),
                returned_by = $4,
                condition_note = $5
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, book_id, learner_id, staff_user_id, borrowed_at, due_at, returned_at, status, condition_note`,
        [tenantId, loanId, body.outcome, auth.user.id, body.condition_note ?? null],
      );

      if (body.outcome === "returned") {
        await tx.query(
          `UPDATE library_books
              SET copies_available = LEAST(copies_total, copies_available + 1),
                  updated_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, row.book_id],
        );
      }

      await recordSecurityEvent(tx, {
        eventType: "library.loan.returned",
        actorUserId: auth.user.id,
        tenantId,
        detail: { loanId, bookId: row.book_id, outcome: body.outcome },
        ip,
      });

      const out = updated.rows[0]!;
      return {
        loan: {
          ...out,
          borrowed_at: out.borrowed_at.toISOString(),
          due_at: out.due_at.toISOString(),
          returned_at: out.returned_at ? out.returned_at.toISOString() : null,
        },
      };
    });
  });

  // ---------------------------------------------------------------- boarding
  app.get("/v1/tenants/:tenantId/boarding/houses", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.read", { ip, deferAudit: true });
      const rows = await tx.query<{
        id: string;
        name: string;
        gender: "mixed" | "boys" | "girls";
        capacity: number;
        patron_user_id: string | null;
        active: boolean;
        occupied: string;
        created_at: Date;
      }>(
        `SELECT h.id, h.name, h.gender, h.capacity, h.patron_user_id, h.active,
                COUNT(a.id) FILTER (WHERE a.status = 'active')::text AS occupied,
                h.created_at
           FROM boarding_houses h
           LEFT JOIN boarding_allocations a ON a.tenant_id = h.tenant_id AND a.house_id = h.id
          WHERE h.tenant_id = $1
          GROUP BY h.id
          ORDER BY lower(h.name)`,
        [tenantId],
      );
      return {
        items: rows.rows.map((h) => ({
          id: h.id,
          name: h.name,
          gender: h.gender,
          capacity: h.capacity,
          occupied: Number(h.occupied) || 0,
          patron_user_id: h.patron_user_id,
          active: h.active,
          created_at: h.created_at.toISOString(),
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/boarding/houses", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(HouseCreateBody, request.body, "name and capacity are required");

    const created = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.write", { ip, deferAudit: true });
      const dup = await tx.query<{ id: string }>(
        `SELECT id FROM boarding_houses WHERE tenant_id = $1 AND lower(name) = lower($2) LIMIT 1`,
        [tenantId, body.name],
      );
      if (dup.rows[0]) throw conflict("A boarding house with this name already exists");

      const inserted = await tx.query<{
        id: string;
        name: string;
        gender: "mixed" | "boys" | "girls";
        capacity: number;
        patron_user_id: string | null;
        active: boolean;
        created_at: Date;
      }>(
        `INSERT INTO boarding_houses (tenant_id, name, gender, capacity, patron_user_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, gender, capacity, patron_user_id, active, created_at`,
        [tenantId, body.name, body.gender, body.capacity, body.patron_user_id ?? null],
      );
      const house = inserted.rows[0]!;
      await recordSecurityEvent(tx, {
        eventType: "boarding.house.created",
        actorUserId: auth.user.id,
        tenantId,
        detail: { houseId: house.id, capacity: house.capacity, gender: house.gender },
        ip,
      });
      return { house: { ...house, occupied: 0, created_at: house.created_at.toISOString() } };
    });

    return reply.status(201).send(created);
  });

  app.get("/v1/tenants/:tenantId/boarding/allocations", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const q = (request.query ?? {}) as Record<string, unknown>;
    const houseId = typeof q.house_id === "string" && q.house_id.trim() ? q.house_id.trim() : null;
    if (houseId) assertUuid(houseId, "house_id");

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.read", { ip, deferAudit: true });
      const params: unknown[] = [tenantId];
      let houseSql = "";
      if (houseId) {
        params.push(houseId);
        houseSql = ` AND a.house_id = $${params.length}`;
      }
      const rows = await tx.query<{
        id: string;
        house_id: string;
        house_name: string;
        learner_id: string;
        learner_name: string;
        academic_year_id: string | null;
        bed_label: string;
        allocated_at: Date;
        vacated_at: Date | null;
        status: "active" | "vacated";
        notes: string | null;
      }>(
        `SELECT a.id, a.house_id, h.name AS house_name, a.learner_id, l.full_name AS learner_name,
                a.academic_year_id, a.bed_label, a.allocated_at, a.vacated_at, a.status, a.notes
           FROM boarding_allocations a
           JOIN boarding_houses h ON h.tenant_id = a.tenant_id AND h.id = a.house_id
           JOIN learners l ON l.tenant_id = a.tenant_id AND l.id = a.learner_id
          WHERE a.tenant_id = $1${houseSql}
          ORDER BY a.status, h.name, a.bed_label
          LIMIT 200`,
        params,
      );
      return {
        items: rows.rows.map((r) => ({
          id: r.id,
          house_id: r.house_id,
          house_name: r.house_name,
          learner_id: r.learner_id,
          learner_name: r.learner_name,
          academic_year_id: r.academic_year_id,
          bed_label: r.bed_label,
          allocated_at: r.allocated_at.toISOString(),
          vacated_at: r.vacated_at ? r.vacated_at.toISOString() : null,
          status: r.status,
          notes: r.notes,
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/boarding/allocations", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(AllocationCreateBody, request.body, "house_id, learner_id and bed_label are required");

    const created = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.write", { ip, deferAudit: true });
      const house = await tx.query<{ id: string; capacity: number; active: boolean }>(
        `SELECT id, capacity, active FROM boarding_houses WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, body.house_id],
      );
      if (!house.rows[0] || !house.rows[0].active) throw notFound("Active boarding house not found");

      const learner = await tx.query<{ id: string }>(
        `SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true`,
        [tenantId, body.learner_id],
      );
      if (!learner.rows[0]) throw notFound("Active learner not found");

      const existing = await tx.query<{ id: string }>(
        `SELECT id FROM boarding_allocations WHERE tenant_id = $1 AND learner_id = $2 AND status = 'active' LIMIT 1`,
        [tenantId, body.learner_id],
      );
      if (existing.rows[0]) throw conflict("Learner already has an active boarding allocation");

      const occupied = await tx.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM boarding_allocations WHERE tenant_id = $1 AND house_id = $2 AND status = 'active'`,
        [tenantId, body.house_id],
      );
      if (Number(occupied.rows[0]?.cnt ?? "0") >= house.rows[0].capacity) {
        throw conflict("Boarding house is at full capacity");
      }

      const inserted = await tx.query<{
        id: string;
        house_id: string;
        learner_id: string;
        academic_year_id: string | null;
        bed_label: string;
        allocated_at: Date;
        status: "active";
        notes: string | null;
      }>(
        `INSERT INTO boarding_allocations (tenant_id, house_id, learner_id, academic_year_id, bed_label, notes, allocated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, house_id, learner_id, academic_year_id, bed_label, allocated_at, status, notes`,
        [tenantId, body.house_id, body.learner_id, body.academic_year_id ?? null, body.bed_label, body.notes ?? null, auth.user.id],
      );
      const alloc = inserted.rows[0]!;
      await recordSecurityEvent(tx, {
        eventType: "boarding.allocation.created",
        actorUserId: auth.user.id,
        tenantId,
        detail: { allocationId: alloc.id, houseId: body.house_id, learnerId: body.learner_id },
        ip,
      });
      return {
        allocation: {
          ...alloc,
          allocated_at: alloc.allocated_at.toISOString(),
          vacated_at: null,
        },
      };
    });

    return reply.status(201).send(created);
  });

  app.post("/v1/tenants/:tenantId/boarding/allocations/:allocationId/vacate", async (request) => {
    const { tenantId, allocationId } = request.params as { tenantId: string; allocationId: string };
    assertUuid(allocationId, "allocationId");
    const body = parseOrThrow(AllocationVacateBody, request.body ?? {}, "Invalid vacate payload");

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.learner.write", { ip, deferAudit: true });
      const cur = await tx.query<{ id: string; status: string; notes: string | null }>(
        `SELECT id, status, notes FROM boarding_allocations WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, allocationId],
      );
      const row = cur.rows[0];
      if (!row) throw notFound("Boarding allocation not found");
      if (row.status !== "active") throw conflict("Boarding allocation is already vacated");

      const updated = await tx.query<{
        id: string;
        house_id: string;
        learner_id: string;
        academic_year_id: string | null;
        bed_label: string;
        allocated_at: Date;
        vacated_at: Date | null;
        status: "vacated";
        notes: string | null;
      }>(
        `UPDATE boarding_allocations
            SET status = 'vacated',
                vacated_at = now(),
                notes = COALESCE($3, notes),
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, house_id, learner_id, academic_year_id, bed_label, allocated_at, vacated_at, status, notes`,
        [tenantId, allocationId, body.notes ?? null],
      );

      await recordSecurityEvent(tx, {
        eventType: "boarding.allocation.vacated",
        actorUserId: auth.user.id,
        tenantId,
        detail: { allocationId },
        ip,
      });

      const out = updated.rows[0]!;
      return {
        allocation: {
          ...out,
          allocated_at: out.allocated_at.toISOString(),
          vacated_at: out.vacated_at ? out.vacated_at.toISOString() : null,
        },
      };
    });
  });

  // ---------------------------------------------------------------- data retention policy (migration 174)
  app.get("/v1/tenants/:tenantId/retention-policy", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.school_profile.read", { ip, deferAudit: true });
      const row = await tx.query<{
        audit_retention_days: number;
        attendance_retention_days: number;
        finance_retention_days: number;
        learner_records_retention_days: number;
        visitor_log_retention_days: number;
        auto_archive_enabled: boolean;
        updated_at: Date;
      }>(
        `SELECT audit_retention_days, attendance_retention_days, finance_retention_days,
                learner_records_retention_days, visitor_log_retention_days, auto_archive_enabled, updated_at
           FROM school_retention_policies
          WHERE tenant_id = $1`,
        [tenantId],
      );
      const r = row.rows[0];
      if (!r) {
        return {
          policy: {
            ...DEFAULT_RETENTION_POLICY,
            is_default: true,
            updated_at: null,
          },
        };
      }
      return {
        policy: {
          audit_retention_days: r.audit_retention_days,
          attendance_retention_days: r.attendance_retention_days,
          finance_retention_days: r.finance_retention_days,
          learner_records_retention_days: r.learner_records_retention_days,
          visitor_log_retention_days: r.visitor_log_retention_days,
          auto_archive_enabled: r.auto_archive_enabled,
          is_default: false,
          updated_at: r.updated_at.toISOString(),
        },
      };
    });
  });

  app.put("/v1/tenants/:tenantId/retention-policy", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(RetentionPolicyBody, request.body, "Valid retention days and auto_archive_enabled are required");

    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.school_profile.write", { ip, deferAudit: true });
      if (!mayAdminister(auth.authz)) {
        throw forbidden("Only a school administrator can change data retention policy");
      }
      await assertRecentAuth(tx, app.appConfig, auth.session.id);

      const saved = await tx.query<{
        audit_retention_days: number;
        attendance_retention_days: number;
        finance_retention_days: number;
        learner_records_retention_days: number;
        visitor_log_retention_days: number;
        auto_archive_enabled: boolean;
        updated_at: Date;
      }>(
        `INSERT INTO school_retention_policies (
           tenant_id, audit_retention_days, attendance_retention_days, finance_retention_days,
           learner_records_retention_days, visitor_log_retention_days, auto_archive_enabled, updated_by, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (tenant_id) DO UPDATE SET
           audit_retention_days = EXCLUDED.audit_retention_days,
           attendance_retention_days = EXCLUDED.attendance_retention_days,
           finance_retention_days = EXCLUDED.finance_retention_days,
           learner_records_retention_days = EXCLUDED.learner_records_retention_days,
           visitor_log_retention_days = EXCLUDED.visitor_log_retention_days,
           auto_archive_enabled = EXCLUDED.auto_archive_enabled,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING audit_retention_days, attendance_retention_days, finance_retention_days,
                   learner_records_retention_days, visitor_log_retention_days, auto_archive_enabled, updated_at`,
        [
          tenantId,
          body.audit_retention_days,
          body.attendance_retention_days,
          body.finance_retention_days,
          body.learner_records_retention_days,
          body.visitor_log_retention_days,
          body.auto_archive_enabled,
          auth.user.id,
        ],
      );

      await recordSecurityEvent(tx, {
        eventType: "school.retention_policy.updated",
        actorUserId: auth.user.id,
        tenantId,
        detail: { autoArchiveEnabled: body.auto_archive_enabled },
        ip,
      });

      const r = saved.rows[0]!;
      return {
        policy: {
          audit_retention_days: r.audit_retention_days,
          attendance_retention_days: r.attendance_retention_days,
          finance_retention_days: r.finance_retention_days,
          learner_records_retention_days: r.learner_records_retention_days,
          visitor_log_retention_days: r.visitor_log_retention_days,
          auto_archive_enabled: r.auto_archive_enabled,
          is_default: false,
          updated_at: r.updated_at.toISOString(),
        },
      };
    });
  });
}
