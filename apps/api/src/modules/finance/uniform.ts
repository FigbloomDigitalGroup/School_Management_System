import { randomUUID } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { AppError, conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { pageQuery, type Page, type PageInput } from "../academics/pagination.js";
import { assertEducationLevelYear, type EducationLevel } from "../academics/structure.js";
import { pgCode } from "../academics/pgError.js";
import { getInvoice, voidCharge, type PublicInvoice } from "./invoices.js";
import { assertWholeShillings, feeApplies, MAX_AMOUNT_MINOR, toMinor } from "./money.js";

/**
 * Uniform (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4): a price list and sales that go on the learner's invoice as a charge.
 *  - Amounts come ONLY from the price list: a sale names an item and a quantity, never an amount.
 *  - A sale inserts a `finance_charges` row (the existing machinery, migration 037) and its `finance_uniform_sales` row in ONE
 *    transaction; the invoice total is derived by the existing triggers. Nothing about invoices or charges changes.
 *  - A sale is voided by voiding its charge (the existing charge guard: refused when the invoice is already paid past what would
 *    remain) and then stamping the sale. A sale whose charge was voided by an administrator through the charge route counts as voided.
 *  - Stock is not tracked.
 */

export const MAX_UNIFORM_ITEMS = 500;
export const MAX_SALE_LINES = 30;
const NO_LIVE_INVOICE = "Bill the term for this learner first";

/** A refusal of a request that is well formed but cannot be done in the current state. */
function unprocessable(message: string): AppError {
  return new AppError(422, "validation_error", message);
}

// ------------------------------------------------------------------------------------------------ price list

export type UniformScope = "all" | "form_level";

export interface PublicUniformItem {
  id: string;
  name: string;
  size_label: string | null;
  price_minor: number;
  applies_to: UniformScope;
  form_level: number | null;
  /** The level of the year group a `form_level` item names (migration 189); null: every class at that year number, whatever its level. */
  education_level: EducationLevel | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

type ItemRow = {
  id: string;
  name: string;
  size_label: string | null;
  price_minor: string;
  applies_to: UniformScope;
  form_level: number | null;
  education_level: EducationLevel | null;
  active: boolean;
  created_at: Date;
  updated_at: Date;
};

const ITEM_COLS = `id, name, size_label, price_minor, applies_to, form_level, education_level, active, created_at, updated_at`;

function mapItem(r: ItemRow): PublicUniformItem {
  return {
    id: r.id,
    name: r.name,
    size_label: r.size_label,
    price_minor: toMinor(r.price_minor),
    applies_to: r.applies_to,
    form_level: r.form_level,
    education_level: r.education_level,
    active: r.active,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

/** The same audience rule as a fee item's scope: a form level goes with `form_level` and with nothing else. */
function checkScope(applies_to: UniformScope, form_level: number | null | undefined): number | null {
  if (applies_to === "form_level") {
    if (form_level === null || form_level === undefined) throw validationError("form_level is required when applies_to is form_level");
    return form_level;
  }
  if (form_level !== null && form_level !== undefined) throw validationError("form_level is only used when applies_to is form_level");
  return null;
}

/**
 * The level an item names (migration 189), with its year number: only a `form_level` item names one, and only a level that takes that year (the
 * classes' own pairs). Null is the number-only form: every class at that year number, whatever its level.
 */
function checkLevel(education_level: EducationLevel | null, applies_to: UniformScope, form_level: number | null): EducationLevel | null {
  if (education_level === null) return null;
  if (applies_to !== "form_level") throw validationError("education_level is only used when applies_to is form_level");
  assertEducationLevelYear(education_level, form_level, null);
  return education_level;
}

/** A year group in the school's own words, for a refusal: "Playgroup", "PP2", "Grade 4", "Form 3" (the web's `yearLabel`). */
function yearWords(level: EducationLevel, year: number): string {
  if (level === "playgroup") return "Playgroup";
  if (level === "pre_primary") return `PP${year}`;
  if (level === "secondary") return `Form ${year}`;
  return `Grade ${year}`;
}

function cleanSize(size: string | null | undefined): string | null {
  if (size === null || size === undefined) return null;
  const s = size.trim();
  if (s.length === 0) return null;
  if (s.length > 20) throw validationError("size_label must be at most 20 characters");
  return s;
}

function cleanName(name: string): string {
  const n = name.trim();
  if (n.length < 1 || n.length > 80) throw validationError("name must be 1-80 characters");
  return n;
}

async function getItemRow(tx: Tx, tenantId: string, itemId: string, lock = false): Promise<PublicUniformItem> {
  const res = await tx.query<ItemRow>(`SELECT ${ITEM_COLS} FROM finance_uniform_items WHERE tenant_id = $1 AND id = $2${lock ? " FOR UPDATE" : ""}`, [tenantId, itemId]);
  if (!res.rows[0]) throw notFound("Uniform item not found");
  return mapItem(res.rows[0]);
}

export async function listUniformItems(tx: Tx, input: { tenantId: string; active: boolean | null }): Promise<PublicUniformItem[]> {
  const params: unknown[] = [input.tenantId];
  let where = "tenant_id = $1";
  if (input.active !== null) {
    params.push(input.active);
    where += ` AND active = $${params.length}`;
  }
  const res = await tx.query<ItemRow>(
    `SELECT ${ITEM_COLS} FROM finance_uniform_items WHERE ${where} ORDER BY lower(name), (size_label IS NULL) DESC, lower(size_label), applies_to, form_level NULLS FIRST, education_level NULLS FIRST, id LIMIT ${MAX_UNIFORM_ITEMS}`,
    params,
  );
  return res.rows.map(mapItem);
}

export async function createUniformItem(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; name: string; size_label?: string | null; price_minor: number; applies_to: UniformScope; form_level?: number | null; education_level?: EducationLevel | null; ip?: string | null },
): Promise<PublicUniformItem> {
  const name = cleanName(input.name);
  const size = cleanSize(input.size_label);
  assertWholeShillings(input.price_minor, "price_minor");
  const level = checkScope(input.applies_to, input.form_level);
  const education_level = checkLevel(input.education_level ?? null, input.applies_to, level);
  const count = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM finance_uniform_items WHERE tenant_id = $1`, [input.tenantId]);
  if ((count.rows[0]?.n ?? 0) >= MAX_UNIFORM_ITEMS) throw conflict(`A price list holds at most ${MAX_UNIFORM_ITEMS} items`);
  let id: string;
  try {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to, form_level, education_level, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [input.tenantId, name, size, input.price_minor, input.applies_to, level, education_level, input.actorUserId],
    );
    id = res.rows[0]!.id;
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("This item and size is already on the price list for this audience");
    throw err;
  }
  const item = await getItemRow(tx, input.tenantId, id);
  await recordSecurityEvent(tx, {
    eventType: "finance.uniform.item_created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      uniformItemId: item.id,
      name: item.name,
      sizeLabel: item.size_label,
      priceMinor: item.price_minor,
      appliesTo: item.applies_to,
      formLevel: item.form_level,
      educationLevel: item.education_level,
    },
    ip: input.ip,
  });
  return item;
}

export async function updateUniformItem(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    itemId: string;
    name?: string;
    size_label?: string | null;
    price_minor?: number;
    applies_to?: UniformScope;
    form_level?: number | null;
    education_level?: EducationLevel | null;
    active?: boolean;
    ip?: string | null;
  },
): Promise<PublicUniformItem> {
  const current = await getItemRow(tx, input.tenantId, input.itemId, true);
  const name = input.name !== undefined ? cleanName(input.name) : current.name;
  const size = input.size_label !== undefined ? cleanSize(input.size_label) : current.size_label;
  const price = input.price_minor ?? current.price_minor;
  assertWholeShillings(price, "price_minor");
  const applies_to = input.applies_to ?? current.applies_to;
  // changing the audience to 'all' drops the form level; changing it to a form level needs one
  const level = checkScope(applies_to, input.form_level !== undefined ? input.form_level : input.applies_to === undefined ? current.form_level : null);
  // a request that CHANGES who the item is for (the audience or the year number) and names no level clears the level: the number-only form, so an
  // old client that knows no level never keeps a level that no longer fits (as for a fee, migration 187). One that leaves it as it is leaves the level.
  const moved = applies_to !== current.applies_to || level !== current.form_level;
  const education_level = checkLevel(input.education_level !== undefined ? input.education_level : moved ? null : current.education_level, applies_to, level);
  const active = input.active ?? current.active;
  try {
    await tx.query(
      `UPDATE finance_uniform_items SET name = $3, size_label = $4, price_minor = $5, applies_to = $6, form_level = $7, education_level = $8, active = $9 WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.itemId, name, size, price, applies_to, level, education_level, active],
    );
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("This item and size is already on the price list for this audience");
    throw err;
  }
  const item = await getItemRow(tx, input.tenantId, input.itemId);
  await recordSecurityEvent(tx, {
    eventType: "finance.uniform.item_updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      uniformItemId: item.id,
      from: {
        name: current.name,
        sizeLabel: current.size_label,
        priceMinor: current.price_minor,
        appliesTo: current.applies_to,
        formLevel: current.form_level,
        educationLevel: current.education_level,
        active: current.active,
      },
      to: {
        name: item.name,
        sizeLabel: item.size_label,
        priceMinor: item.price_minor,
        appliesTo: item.applies_to,
        formLevel: item.form_level,
        educationLevel: item.education_level,
        active: item.active,
      },
    },
    ip: input.ip,
  });
  return item;
}

// ------------------------------------------------------------------------------------------------ sales

export interface PublicUniformSale {
  id: string;
  batch_id: string;
  learner_id: string;
  admission_no: string;
  learner_name: string;
  invoice_id: string;
  term_id: string;
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  quantity: number;
  unit_minor: number;
  total_minor: number;
  charge_id: string;
  sold_by: string;
  created_at: string;
  /** Set when the sale was voided: through the sale, or by an administrator voiding its charge. */
  voided_at: string | null;
  void_reason: string | null;
}

type SaleRow = {
  id: string;
  batch_id: string;
  learner_id: string;
  admission_no: string;
  learner_name: string;
  invoice_id: string;
  term_id: string;
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  quantity: number;
  unit_minor: string;
  total_minor: string;
  charge_id: string;
  sold_by: string;
  created_at: Date;
  voided_at: Date | null;
  void_reason: string | null;
};

/** A sale is voided when its own row says so or when its charge was voided (the administrator's charge route). */
const SALE_SELECT = `SELECT s.id, s.batch_id, s.learner_id, l.admission_no, l.full_name AS learner_name, s.invoice_id, inv.term_id, s.uniform_item_id,
       s.item_name, s.size_label, s.quantity, s.unit_minor, s.total_minor, s.charge_id, s.sold_by, s.created_at,
       COALESCE(s.voided_at, c.voided_at) AS voided_at, COALESCE(s.void_reason, c.void_reason) AS void_reason
  FROM finance_uniform_sales s
  JOIN learners l ON l.tenant_id = s.tenant_id AND l.id = s.learner_id
  JOIN finance_invoices inv ON inv.tenant_id = s.tenant_id AND inv.id = s.invoice_id
  JOIN finance_charges c ON c.tenant_id = s.tenant_id AND c.id = s.charge_id`;

function mapSale(r: SaleRow): PublicUniformSale {
  return {
    id: r.id,
    batch_id: r.batch_id,
    learner_id: r.learner_id,
    admission_no: r.admission_no,
    learner_name: r.learner_name,
    invoice_id: r.invoice_id,
    term_id: r.term_id,
    uniform_item_id: r.uniform_item_id,
    item_name: r.item_name,
    size_label: r.size_label,
    quantity: r.quantity,
    unit_minor: toMinor(r.unit_minor),
    total_minor: toMinor(r.total_minor),
    charge_id: r.charge_id,
    sold_by: r.sold_by,
    created_at: r.created_at.toISOString(),
    voided_at: r.voided_at ? r.voided_at.toISOString() : null,
    void_reason: r.void_reason,
  };
}

export async function getUniformSale(tx: Tx, input: { tenantId: string; saleId: string }): Promise<PublicUniformSale> {
  const res = await tx.query<SaleRow>(`${SALE_SELECT} WHERE s.tenant_id = $1 AND s.id = $2`, [input.tenantId, input.saleId]);
  if (!res.rows[0]) throw notFound("Uniform sale not found");
  return mapSale(res.rows[0]);
}

/** The lines of one sale request (what an idempotent replay returns), in the order they were sold. */
export async function listUniformSaleBatch(tx: Tx, input: { tenantId: string; batchId: string }): Promise<PublicUniformSale[]> {
  const res = await tx.query<SaleRow>(`${SALE_SELECT} WHERE s.tenant_id = $1 AND s.batch_id = $2 ORDER BY lower(s.item_name), lower(s.size_label), s.id`, [
    input.tenantId,
    input.batchId,
  ]);
  return res.rows.map(mapSale);
}

export async function listUniformSales(
  tx: Tx,
  input: { tenantId: string; learnerId?: string; invoiceId?: string; termId?: string; voided: boolean | null; page: PageInput },
): Promise<Page<PublicUniformSale>> {
  const params: unknown[] = [input.tenantId];
  const where = ["s.tenant_id = $1"];
  if (input.learnerId) {
    params.push(input.learnerId);
    where.push(`s.learner_id = $${params.length}`);
  }
  if (input.invoiceId) {
    params.push(input.invoiceId);
    where.push(`s.invoice_id = $${params.length}`);
  }
  if (input.termId) {
    params.push(input.termId);
    where.push(`inv.term_id = $${params.length}`);
  }
  if (input.voided !== null) where.push(`(COALESCE(s.voided_at, c.voided_at) IS NOT NULL) = ${input.voided ? "true" : "false"}`);
  const out = await pageQuery<SaleRow>(
    tx,
    `${SALE_SELECT} WHERE ${where.join(" AND ")}`,
    params,
    { name: "uniform_sales", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  return { items: out.rows.map(mapSale), page: out.page };
}

export interface SaleLineInput {
  uniform_item_id: string;
  quantity: number;
}

export interface SoldUniform {
  batch_id: string;
  sales: PublicUniformSale[];
  invoice: PublicInvoice;
}

/**
 * Sell uniform to a learner: one `finance_charges` row (reason "Uniform: Track suit (32-34) x 1") and one sale row per line, in the
 * caller's transaction, on the learner's live invoice for the CURRENT term (the same rule as any charge). The amount of a line is the
 * price list's price times the quantity, nothing else.
 */
export async function sellUniform(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; learner_id: string; lines: SaleLineInput[]; ip?: string | null },
): Promise<SoldUniform> {
  if (input.lines.length < 1 || input.lines.length > MAX_SALE_LINES) throw validationError(`lines must hold 1-${MAX_SALE_LINES} items`);
  const wanted = new Set<string>();
  for (const line of input.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 20) throw validationError("quantity must be a whole number from 1 to 20");
    if (wanted.has(line.uniform_item_id)) throw validationError("an item may appear once in a sale; raise its quantity instead");
    wanted.add(line.uniform_item_id);
  }

  const learner = await tx.query<{ id: string; full_name: string }>(`SELECT id, full_name FROM learners WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.learner_id]);
  if (!learner.rows[0]) throw notFound("Learner not found");

  // the learner's live invoice for the current term (charges only go to the current term's invoice, as for any charge)
  const term = await tx.query<{ id: string; academic_year_id: string }>(`SELECT id, academic_year_id FROM academic_terms WHERE tenant_id = $1 AND is_current ORDER BY starts_on DESC, id LIMIT 1`, [
    input.tenantId,
  ]);
  if (!term.rows[0]) throw unprocessable(`${NO_LIVE_INVOICE}: the school has no current term`);
  const inv = await tx.query<{ id: string }>(
    `SELECT id FROM finance_invoices WHERE tenant_id = $1 AND learner_id = $2 AND term_id = $3 AND voided_at IS NULL ORDER BY created_at DESC, id LIMIT 1`,
    [input.tenantId, input.learner_id, term.rows[0].id],
  );
  if (!inv.rows[0]) throw unprocessable(`${NO_LIVE_INVOICE} (the learner has no live invoice for the current term)`);
  const invoiceId = inv.rows[0].id;
  const locked = await getInvoice(tx, { tenantId: input.tenantId, invoiceId, lock: true });
  if (locked.voided_at) throw unprocessable(`${NO_LIVE_INVOICE} (the learner has no live invoice for the current term)`);

  // the price list: every item must exist, be active and fit the learner (all, or the learner's form level in the term's academic year)
  const items = await tx.query<ItemRow>(`SELECT ${ITEM_COLS} FROM finance_uniform_items WHERE tenant_id = $1 AND id = ANY($2::uuid[]) FOR SHARE`, [input.tenantId, [...wanted]]);
  const byId = new Map(items.rows.map((r) => [r.id, mapItem(r)]));
  const level = await tx.query<{ form_level: number | null; education_level: EducationLevel | null }>(
    `SELECT c.form_level, c.education_level FROM class_memberships cm JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
      WHERE cm.tenant_id = $1 AND cm.learner_id = $2 AND cm.active AND cm.academic_year_id = $3 LIMIT 1`,
    [input.tenantId, input.learner_id, term.rows[0].academic_year_id],
  );
  const formLevel = level.rows[0]?.form_level ?? null;
  // a class with no level recorded counts as secondary, as everywhere a fee is matched (feeApplies, money.ts)
  const classLevel = level.rows[0]?.education_level ?? null;
  const planned: Array<{ item: PublicUniformItem; quantity: number; total: number; reason: string }> = [];
  for (const line of input.lines) {
    const item = byId.get(line.uniform_item_id);
    if (!item) throw notFound("Uniform item not found");
    const label = item.size_label ? `${item.name} (${item.size_label})` : item.name;
    if (!item.active) throw unprocessable(`${label} is no longer on the price list`);
    if (!feeApplies({ applies_to: item.applies_to, form_level: item.form_level, education_level: item.education_level }, { boarding: false, form_level: formLevel, education_level: classLevel })) {
      // an item that names a level says which year group; one that does not says the year number, as it always has
      const wanted = item.education_level ? yearWords(item.education_level, item.form_level!) : `form level ${item.form_level}`;
      const here = formLevel === null ? "not in a class this year" : item.education_level ? `in ${yearWords(classLevel ?? "secondary", formLevel)}` : `in form level ${formLevel}`;
      throw unprocessable(item.applies_to === "form_level" ? `${label} is only sold to ${wanted}, and ${learner.rows[0].full_name} is ${here}` : `${label} is not sold to ${learner.rows[0].full_name}`);
    }
    const total = item.price_minor * line.quantity;
    if (total > MAX_AMOUNT_MINOR) throw unprocessable(`${label} x ${line.quantity} is above the largest amount a charge can carry`);
    planned.push({ item, quantity: line.quantity, total, reason: `Uniform: ${label} x ${line.quantity}` });
  }

  const batchId = randomUUID();
  const saleIds: string[] = [];
  for (const p of planned) {
    const charge = await tx.query<{ id: string }>(
      `INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [input.tenantId, invoiceId, p.total, p.reason, input.actorUserId],
    );
    const sale = await tx.query<{ id: string }>(
      `INSERT INTO finance_uniform_sales (tenant_id, batch_id, learner_id, invoice_id, uniform_item_id, item_name, size_label, quantity, unit_minor, total_minor, charge_id, sold_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [input.tenantId, batchId, input.learner_id, invoiceId, p.item.id, p.item.name, p.item.size_label, p.quantity, p.item.price_minor, p.total, charge.rows[0]!.id, input.actorUserId],
    );
    saleIds.push(sale.rows[0]!.id);
    // the charge is also an ordinary charge on the invoice, so it is audited as one, and as a uniform sale
    await recordSecurityEvent(tx, {
      eventType: "finance.charge.added",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { invoiceId, chargeId: charge.rows[0]!.id, amountMinor: p.total, uniformSaleId: sale.rows[0]!.id },
      ip: input.ip,
    });
    await recordSecurityEvent(tx, {
      eventType: "finance.uniform.sold",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        uniformSaleId: sale.rows[0]!.id,
        batchId,
        learnerId: input.learner_id,
        invoiceId,
        chargeId: charge.rows[0]!.id,
        uniformItemId: p.item.id,
        itemName: p.item.name,
        sizeLabel: p.item.size_label,
        quantity: p.quantity,
        unitMinor: p.item.price_minor,
        totalMinor: p.total,
      },
      ip: input.ip,
    });
  }
  return { batch_id: batchId, sales: await listUniformSaleBatch(tx, { tenantId: input.tenantId, batchId }), invoice: await getInvoice(tx, { tenantId: input.tenantId, invoiceId }) };
}

/**
 * Void a sale: its charge is voided first (the existing charge guard refuses when the invoice is already paid past what would remain,
 * which is a 409 here), then the sale is stamped. The invoice total drops by the sale's total by the existing triggers.
 */
export async function voidUniformSale(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; saleId: string; reason: string; ip?: string | null },
): Promise<{ sale: PublicUniformSale; invoice: PublicInvoice }> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3-300 characters");
  const found = await tx.query<{ invoice_id: string; charge_id: string; voided: boolean }>(
    `SELECT s.invoice_id, s.charge_id, (s.voided_at IS NOT NULL OR c.voided_at IS NOT NULL) AS voided
       FROM finance_uniform_sales s JOIN finance_charges c ON c.tenant_id = s.tenant_id AND c.id = s.charge_id
      WHERE s.tenant_id = $1 AND s.id = $2 FOR UPDATE OF s`,
    [input.tenantId, input.saleId],
  );
  const row = found.rows[0];
  if (!row) throw notFound("Uniform sale not found");
  if (row.voided) throw conflict("This uniform sale is already voided");
  try {
    await voidCharge(tx, { tenantId: input.tenantId, actorUserId: input.actorUserId, invoiceId: row.invoice_id, chargeId: row.charge_id, reason, ip: input.ip });
  } catch (err) {
    // the existing guard: "This charge is already paid for and cannot be voided" (the invoice is paid past what would remain)
    if (err instanceof AppError && err.statusCode === 409 && /already paid for/.test(err.message)) {
      throw conflict("This uniform sale is already paid for (the invoice has been paid past what would remain without it), so it cannot be voided");
    }
    throw err;
  }
  await tx.query(`UPDATE finance_uniform_sales SET voided_at = now(), voided_by = $3, void_reason = $4 WHERE tenant_id = $1 AND id = $2`, [
    input.tenantId,
    input.saleId,
    input.actorUserId,
    reason,
  ]);
  const sale = await getUniformSale(tx, { tenantId: input.tenantId, saleId: input.saleId });
  await recordSecurityEvent(tx, {
    eventType: "finance.uniform.sale_voided",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { uniformSaleId: sale.id, invoiceId: sale.invoice_id, chargeId: sale.charge_id, totalMinor: sale.total_minor },
    ip: input.ip,
  });
  return { sale, invoice: await getInvoice(tx, { tenantId: input.tenantId, invoiceId: row.invoice_id }) };
}

// ------------------------------------------------------------------------------------------------ report

export interface UniformReportItem {
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  quantity: number;
  revenue_minor: number;
}

export interface UniformReportLearner {
  learner_id: string;
  admission_no: string;
  full_name: string;
  quantity: number;
  revenue_minor: number;
}

export interface UniformReport {
  from: string | null;
  to: string | null;
  /** Live sales only (a voided sale, or one whose charge was voided, is in none of these numbers except the `voided_*` totals). */
  total_quantity: number;
  total_revenue_minor: number;
  voided_sales: number;
  voided_minor: number;
  by_item: UniformReportItem[];
  by_learner: UniformReportLearner[];
}

/**
 * What a date range (inclusive, the school's own calendar days, of the day each sale was made) sold, per item and size and per learner.
 * Revenue is what was put on invoices as uniform charges: like every fee report it says nothing about what was paid.
 */
export async function uniformReport(tx: Tx, input: { tenantId: string; from?: string; to?: string }): Promise<UniformReport> {
  if (input.from && input.to && input.from > input.to) throw validationError("from must be on or before to");
  const params: unknown[] = [input.tenantId];
  const where = ["s.tenant_id = $1"];
  const day = `(s.created_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = s.tenant_id), 'Africa/Nairobi'))::date`;
  if (input.from) {
    params.push(input.from);
    where.push(`${day} >= $${params.length}::date`);
  }
  if (input.to) {
    params.push(input.to);
    where.push(`${day} <= $${params.length}::date`);
  }
  const JOINS = `FROM finance_uniform_sales s JOIN finance_charges c ON c.tenant_id = s.tenant_id AND c.id = s.charge_id`;
  const WHERE = `WHERE ${where.join(" AND ")}`;
  const LIVE = `s.voided_at IS NULL AND c.voided_at IS NULL`;
  const totals = await tx.query<{ quantity: string; revenue: string; voided_sales: number; voided_minor: string }>(
    `SELECT COALESCE(sum(s.quantity) FILTER (WHERE ${LIVE}), 0) AS quantity,
            COALESCE(sum(s.total_minor) FILTER (WHERE ${LIVE}), 0) AS revenue,
            (count(*) FILTER (WHERE NOT (${LIVE})))::int AS voided_sales,
            COALESCE(sum(s.total_minor) FILTER (WHERE NOT (${LIVE})), 0) AS voided_minor
       ${JOINS} ${WHERE}`,
    params,
  );
  const items = await tx.query<{ uniform_item_id: string; item_name: string; size_label: string | null; quantity: string; revenue: string }>(
    `SELECT s.uniform_item_id, s.item_name, s.size_label, sum(s.quantity) AS quantity, sum(s.total_minor) AS revenue
       ${JOINS} ${WHERE} AND ${LIVE}
      GROUP BY s.uniform_item_id, s.item_name, s.size_label
      ORDER BY lower(s.item_name), (s.size_label IS NULL) DESC, lower(s.size_label), s.uniform_item_id`,
    params,
  );
  const learners = await tx.query<{ learner_id: string; admission_no: string; full_name: string; quantity: string; revenue: string }>(
    `SELECT s.learner_id, l.admission_no, l.full_name, sum(s.quantity) AS quantity, sum(s.total_minor) AS revenue
       ${JOINS} JOIN learners l ON l.tenant_id = s.tenant_id AND l.id = s.learner_id ${WHERE} AND ${LIVE}
      GROUP BY s.learner_id, l.admission_no, l.full_name
      ORDER BY lower(l.full_name), s.learner_id`,
    params,
  );
  const t = totals.rows[0];
  return {
    from: input.from ?? null,
    to: input.to ?? null,
    total_quantity: toMinor(t?.quantity ?? "0"),
    total_revenue_minor: toMinor(t?.revenue ?? "0"),
    voided_sales: t?.voided_sales ?? 0,
    voided_minor: toMinor(t?.voided_minor ?? "0"),
    by_item: items.rows.map((r) => ({ uniform_item_id: r.uniform_item_id, item_name: r.item_name, size_label: r.size_label, quantity: toMinor(r.quantity), revenue_minor: toMinor(r.revenue) })),
    by_learner: learners.rows.map((r) => ({ learner_id: r.learner_id, admission_no: r.admission_no, full_name: r.full_name, quantity: toMinor(r.quantity), revenue_minor: toMinor(r.revenue) })),
  };
}
