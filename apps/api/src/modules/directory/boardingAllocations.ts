import type { Tx } from "../../db/sql.js";
import { conflict, notFound } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";

export interface BoardingAllocationRow {
  id: string;
  house_id: string;
  learner_id: string;
  academic_year_id: string | null;
  bed_label: string;
  allocated_at: Date;
  status: "active";
  notes: string | null;
}

/**
 * Puts a learner in a boarding house, in the caller's transaction. The one place this is done: the
 * `POST /v1/tenants/:tenantId/boarding/allocations` route and the learner updates CSV import both call it, so a house can never be
 * over-filled, or a learner allocated twice, by one path that the other forbids.
 *
 * - The house must be active; it is locked while its occupancy is counted, so two allocations cannot both take its last bed.
 * - The learner must be active and must not already hold an active allocation (409), and the house must have room (409).
 * - The learner being a boarder is NOT required: the school may allocate a day scholar (the caller decides whether to say so).
 */
export async function allocateLearnerToHouse(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    houseId: string;
    learnerId: string;
    academicYearId?: string | null;
    bedLabel: string;
    notes?: string | null;
    ip: string | null;
  },
): Promise<BoardingAllocationRow> {
  const house = await tx.query<{ id: string; capacity: number; active: boolean }>(
    `SELECT id, capacity, active FROM boarding_houses WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.houseId],
  );
  if (!house.rows[0] || !house.rows[0].active) throw notFound("Active boarding house not found");

  const learner = await tx.query<{ id: string }>(
    `SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true`,
    [input.tenantId, input.learnerId],
  );
  if (!learner.rows[0]) throw notFound("Active learner not found");

  const existing = await tx.query<{ id: string }>(
    `SELECT id FROM boarding_allocations WHERE tenant_id = $1 AND learner_id = $2 AND status = 'active' LIMIT 1`,
    [input.tenantId, input.learnerId],
  );
  if (existing.rows[0]) throw conflict("Learner already has an active boarding allocation");

  const occupied = await tx.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM boarding_allocations WHERE tenant_id = $1 AND house_id = $2 AND status = 'active'`,
    [input.tenantId, input.houseId],
  );
  if (Number(occupied.rows[0]?.cnt ?? "0") >= house.rows[0].capacity) {
    throw conflict("Boarding house is at full capacity");
  }

  const inserted = await tx.query<BoardingAllocationRow>(
    `INSERT INTO boarding_allocations (tenant_id, house_id, learner_id, academic_year_id, bed_label, notes, allocated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, house_id, learner_id, academic_year_id, bed_label, allocated_at, status, notes`,
    [input.tenantId, input.houseId, input.learnerId, input.academicYearId ?? null, input.bedLabel, input.notes ?? null, input.actorUserId],
  );
  const alloc = inserted.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "boarding.allocation.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { allocationId: alloc.id, houseId: input.houseId, learnerId: input.learnerId },
    ip: input.ip,
  });
  return alloc;
}
