import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import type { PageInfo } from "../../http/pagination.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { recordStockMovement } from "../inventory/stock.js";

/**
 * Medicine given at a sick bay visit, and the Medical stock picker (docs/SICK-BAY-VISIT.md, migration 137). The Supabase twin is
 * `visit_medications` with its `visit_medications_stamp` trigger and `medical_stock()` (20261101300000_medical.sql).
 *
 * A medicine given is a record of care: it is only ever added. A stock-linked line takes the units off the stock line through a
 * real `used` movement (`recordStockMovement`, the same code as `POST /inventory/movements`), in the same transaction, so a
 * refusal anywhere (not enough left, a written-off item, a discharged visit) leaves no medicine row and no movement.
 */

/** What the API says about one medicine given. No movement id and no name: only ids, the drug, the dose and the units. */
export interface VisitMedication {
  id: string;
  visit_id: string;
  drug: string;
  dose: string;
  given_at: string;
  given_by: string | null;
  inventory_item_id: string | null;
  stock_quantity: number | null;
}

interface MedicationRow extends Omit<VisitMedication, "given_at"> {
  given_at: Date | string;
}

const MED_COLS = `id, visit_id, drug, dose, given_at, given_by, inventory_item_id, stock_quantity`;

function mapMedication(row: MedicationRow): VisitMedication {
  return { ...row, given_at: row.given_at instanceof Date ? row.given_at.toISOString() : row.given_at };
}

/** A visit may come in, and a medicine be given, up to this long after "now" (clock difference between the nurse and the server). */
export const FUTURE_SLACK_MINUTES = 5;
/** The earliest a visit's time in may be set: a year and a day back. */
export const MAX_BACKDATE_DAYS = 366;

/** 400 when `instant` is more than the slack after now. `field` is only used in the message. */
export async function assertNotInTheFuture(tx: Tx, instant: string, field: string): Promise<void> {
  const r = await tx.query<{ future: boolean }>(
    `SELECT $1::timestamptz > now() + make_interval(mins => $2) AS future`,
    [instant, FUTURE_SLACK_MINUTES],
  );
  if (r.rows[0]!.future) throw validationError(`${field} cannot be more than ${FUTURE_SLACK_MINUTES} minutes in the future`);
}

/** 400 when `instant` is further back than MAX_BACKDATE_DAYS. */
export async function assertNotTooOld(tx: Tx, instant: string, field: string): Promise<void> {
  const r = await tx.query<{ old: boolean }>(`SELECT $1::timestamptz < now() - make_interval(days => $2) AS old`, [
    instant,
    MAX_BACKDATE_DAYS,
  ]);
  if (r.rows[0]!.old) throw validationError(`${field} cannot be more than ${MAX_BACKDATE_DAYS} days in the past`);
}

/**
 * The medicines of these visits, oldest first (then by id) inside each visit, in ONE statement for the whole response. Every
 * visit the API returns carries its `medications`, so every route goes through here and they cannot disagree.
 */
export async function withMedications<T extends { id: string }>(
  tx: Tx,
  tenantId: string,
  visits: T[],
): Promise<Array<T & { medications: VisitMedication[] }>> {
  if (visits.length === 0) return [];
  const res = await tx.query<MedicationRow>(
    `SELECT ${MED_COLS} FROM visit_medications WHERE tenant_id = $1 AND visit_id = ANY($2::uuid[]) ORDER BY given_at, id`,
    [tenantId, visits.map((v) => v.id)],
  );
  const byVisit = new Map<string, VisitMedication[]>();
  for (const row of res.rows) {
    const list = byVisit.get(row.visit_id) ?? [];
    list.push(mapMedication(row));
    byVisit.set(row.visit_id, list);
  }
  return visits.map((v) => ({ ...v, medications: byVisit.get(v.id) ?? [] }));
}

export async function getVisitMedication(tx: Tx, tenantId: string, medicationId: string): Promise<VisitMedication | null> {
  const res = await tx.query<MedicationRow>(`SELECT ${MED_COLS} FROM visit_medications WHERE tenant_id = $1 AND id = $2`, [
    tenantId,
    medicationId,
  ]);
  return res.rows[0] ? mapMedication(res.rows[0]) : null;
}

export const MEDICINE_DISCHARGED_MESSAGE = "A discharged sick bay visit is final";
export const NOT_A_MEDICAL_LINE_MESSAGE = "Pick a Medical stock line from this school's inventory";

export interface MedicationInput {
  tenantId: string;
  actorUserId: string;
  visitId: string;
  drug: string;
  dose: string;
  given_at?: string;
  inventory_item_id?: string;
  stock_quantity?: number;
}

/**
 * Adds one medicine to an OPEN visit. The visit is locked first (as `PATCH` does), so a discharge cannot slip in between the
 * check and the insert. With a stock line, the same transaction posts a `used` movement ("Sick bay", no learner, drug or dose in
 * it) and stores its id here.
 */
export async function addVisitMedication(tx: Tx, input: MedicationInput): Promise<VisitMedication> {
  const drug = input.drug.trim();
  const dose = input.dose.trim();
  if (drug.length < 1 || drug.length > 120) throw validationError("drug must be 1 to 120 characters");
  if (dose.length < 1 || dose.length > 120) throw validationError("dose must be 1 to 120 characters");
  if ((input.inventory_item_id === undefined) !== (input.stock_quantity === undefined)) {
    throw validationError("inventory_item_id and stock_quantity go together: send both or neither");
  }

  const visit = await tx.query<{ time_out: Date | null; learner_id: string }>(
    `SELECT time_out, learner_id FROM sick_bay_visits WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.visitId],
  );
  if (!visit.rows[0]) throw notFound("Sick bay visit not found");
  if (visit.rows[0].time_out !== null) throw conflict(MEDICINE_DISCHARGED_MESSAGE);

  // The moment it was given: now unless the nurse says so; never later than the slack allows, never before the visit began
  // (compared to the millisecond the API shows, so a time read back from the visit is accepted).
  if (input.given_at !== undefined) {
    await assertNotInTheFuture(tx, input.given_at, "given_at");
    const early = await tx.query<{ early: boolean }>(
      `SELECT $3::timestamptz < date_trunc('milliseconds', time_in) AS early FROM sick_bay_visits WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.visitId, input.given_at],
    );
    if (early.rows[0]!.early) throw validationError("given_at cannot be before the visit began");
  }
  // `given_at` comes back as text, not a Date, so a default taken from the visit's own time in keeps its microseconds when it is stored.
  const when = await tx.query<{ given_at: string; day: string }>(
    `SELECT g::text AS given_at,
            LEAST((g AT TIME ZONE z)::date, (now() AT TIME ZONE z)::date)::text AS day
       FROM (SELECT COALESCE($3::timestamptz, GREATEST(now(), (SELECT v.time_in FROM sick_bay_visits v WHERE v.tenant_id = $1 AND v.id = $2))) AS g,
                    COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = $1), 'Africa/Nairobi') AS z) s`,
    [input.tenantId, input.visitId, input.given_at ?? null],
  );
  const givenAt = when.rows[0]!.given_at;

  let movementId: string | null = null;
  if (input.inventory_item_id !== undefined) {
    const item = await tx.query<{ category: string }>(`SELECT category FROM inventory_items WHERE tenant_id = $1 AND id = $2`, [
      input.tenantId,
      input.inventory_item_id,
    ]);
    // Another school's item is invisible here, so it answers exactly as an unknown one does.
    if (!item.rows[0]) throw notFound("Inventory item not found");
    if (item.rows[0].category !== "medical") throw validationError(NOT_A_MEDICAL_LINE_MESSAGE);
    const { movement } = await recordStockMovement(tx, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      itemId: input.inventory_item_id,
      kind: "used",
      quantity: input.stock_quantity!,
      occurredOn: when.rows[0]!.day,
      purpose: "Sick bay",
      note: "Medicine given at a sick bay visit",
    });
    movementId = movement.id;
  }

  const inserted = await tx.query<MedicationRow>(
    `INSERT INTO visit_medications (tenant_id, visit_id, drug, dose, given_at, given_by, inventory_item_id, stock_quantity, movement_id)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9)
     RETURNING ${MED_COLS}`,
    [
      input.tenantId,
      input.visitId,
      drug,
      dose,
      givenAt,
      input.actorUserId,
      input.inventory_item_id ?? null,
      input.stock_quantity ?? null,
      movementId,
    ],
  );
  const medication = mapMedication(inserted.rows[0]!);
  // Ids, whether stock was used and how many units. Never the drug, the dose or a name.
  await recordSecurityEvent(tx, {
    eventType: "health.sick_bay.medication_given",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      visitId: input.visitId,
      medicationId: medication.id,
      learnerId: visit.rows[0].learner_id,
      stockUsed: movementId !== null,
      stockQuantity: input.stock_quantity ?? null,
    },
  });
  return medication;
}

/** One Medical stock line for the nurse's picker (Supabase `medical_stock()`, plus the unit). */
export interface MedicalStockItem {
  id: string;
  name: string;
  quantity: number;
  unit: string | null;
}

/**
 * The school's live Medical stock lines (category medical, tracking stock, not written off), by name then id, with what is left.
 * The nurse holds `resource.medical.read`, not the inventory permissions, so this is the Medical area's own door onto the
 * register: it shows nothing a picker does not need (no price, location or notes). Keyset-paged; the cursor is bound to the school.
 */
export async function listMedicalStock(
  tx: Tx,
  tenantId: string,
  page: PageInput,
): Promise<{ items: MedicalStockItem[]; page: PageInfo }> {
  const inner = `SELECT id, name, quantity, unit FROM inventory_items
    WHERE tenant_id = $1 AND category = 'medical' AND tracking = 'stock' AND retired_at IS NULL`;
  const res = await pageQuery<MedicalStockItem & { id: string }>(
    tx,
    inner,
    [tenantId],
    { name: "medical_stock_name_asc", expr: "q.name", type: "text", dir: "asc" },
    page,
  );
  return { items: res.rows.map(({ page_key: _pk, ...rest }) => rest), page: res.page };
}
