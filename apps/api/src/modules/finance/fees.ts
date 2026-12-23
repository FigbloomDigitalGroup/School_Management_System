import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { pageQuery, type Page, type PageInput } from "../academics/pagination.js";
import { pgCode } from "../academics/pgError.js";
import { assertEducationLevelYear, type EducationLevel } from "../academics/structure.js";
import { assertWholeShillings, toMinor, type FeeScope } from "./money.js";

/**
 * Fee structure (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 1): categories (the school's own headings), fees (the stable definition,
 * across terms) and choices (a learner opted in to an optional fee). A fee's amount in one term is still a fee ITEM (feeItems.ts):
 * billing reads items. The fee's name, scope and archive state are copied onto its active items here and kept in step.
 */

export const MAX_CHOICE_IDS = 500;

// ------------------------------------------------------------------------------------------------ categories

export interface PublicFeeCategory {
  id: string;
  name: string;
  sort_order: number;
  active: boolean;
  /** Active fees under this heading. */
  fee_count: number;
  created_at: string;
  updated_at: string;
}

type CategoryRow = { id: string; name: string; sort_order: number; active: boolean; fee_count: number; created_at: Date; updated_at: Date };

const CATEGORY_SELECT = `SELECT c.id, c.name, c.sort_order, c.active, c.created_at, c.updated_at,
       (SELECT count(*)::int FROM finance_fees f WHERE f.tenant_id = c.tenant_id AND f.category_id = c.id AND f.active) AS fee_count
  FROM finance_fee_categories c`;

function mapCategory(r: CategoryRow): PublicFeeCategory {
  return { id: r.id, name: r.name, sort_order: r.sort_order, active: r.active, fee_count: r.fee_count, created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString() };
}

async function getCategory(tx: Tx, tenantId: string, id: string): Promise<PublicFeeCategory> {
  const res = await tx.query<CategoryRow>(`${CATEGORY_SELECT} WHERE c.tenant_id = $1 AND c.id = $2`, [tenantId, id]);
  if (!res.rows[0]) throw notFound("Fee category not found");
  return mapCategory(res.rows[0]);
}

export async function listFeeCategories(tx: Tx, input: { tenantId: string }): Promise<PublicFeeCategory[]> {
  const res = await tx.query<CategoryRow>(`${CATEGORY_SELECT} WHERE c.tenant_id = $1 ORDER BY c.sort_order, lower(c.name), c.id`, [input.tenantId]);
  return res.rows.map(mapCategory);
}

export async function createFeeCategory(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; name: string; sort_order?: number; ip?: string | null },
): Promise<PublicFeeCategory> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 80) throw validationError("name must be 1-80 characters");
  try {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO finance_fee_categories (tenant_id, name, sort_order, created_by)
       VALUES ($1, $2, COALESCE($3::int, (SELECT COALESCE(max(sort_order), 0) + 10 FROM finance_fee_categories WHERE tenant_id = $1)), $4) RETURNING id`,
      [input.tenantId, name, input.sort_order ?? null, input.actorUserId],
    );
    const category = await getCategory(tx, input.tenantId, res.rows[0]!.id);
    await recordSecurityEvent(tx, {
      eventType: "finance.fee_category.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { categoryId: category.id, name: category.name, sortOrder: category.sort_order },
      ip: input.ip,
    });
    return category;
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("A fee category with this name already exists");
    throw err;
  }
}

export async function updateFeeCategory(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; categoryId: string; name?: string; sort_order?: number; active?: boolean; ip?: string | null },
): Promise<PublicFeeCategory> {
  const current = await getCategory(tx, input.tenantId, input.categoryId);
  const name = input.name !== undefined ? input.name.trim() : current.name;
  if (name.length < 1 || name.length > 80) throw validationError("name must be 1-80 characters");
  const sort_order = input.sort_order ?? current.sort_order;
  const active = input.active ?? current.active;
  try {
    await tx.query(`UPDATE finance_fee_categories SET name = $3, sort_order = $4, active = $5 WHERE tenant_id = $1 AND id = $2`, [
      input.tenantId,
      input.categoryId,
      name,
      sort_order,
      active,
    ]);
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("A fee category with this name already exists");
    throw err;
  }
  const category = await getCategory(tx, input.tenantId, input.categoryId);
  await recordSecurityEvent(tx, {
    eventType: "finance.fee_category.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      categoryId: category.id,
      from: { name: current.name, sortOrder: current.sort_order, active: current.active },
      to: { name: category.name, sortOrder: category.sort_order, active: category.active },
    },
    ip: input.ip,
  });
  return category;
}

// ------------------------------------------------------------------------------------------------ fees

export type FeeFrequency = "term" | "year" | "one_off";
export type UnitPeriod = "term" | "month";

export interface PublicFee {
  id: string;
  name: string;
  category_id: string | null;
  category_name: string | null;
  category_order: number | null;
  frequency: FeeFrequency;
  new_learners_only: boolean;
  optional: boolean;
  source: "fixed" | "transport" | "activity";
  /** Slice 2: a transport fee is billed per `unit_period` (term or month) x `unit_count`; every other fee is 'term' x 1. */
  unit_period: UnitPeriod;
  unit_count: number;
  applies_to: FeeScope;
  form_level: number | null;
  /**
   * The level of the year group a "one year group" fee names (migration 187), so the fee reaches that level's classes at that year and no
   * other. Null on every fee made before 187 and on any fee made without one: it then reaches every class at that year number.
   */
  education_level: EducationLevel | null;
  /** The learner a "learner"-scoped custom fee is billed to (migration 206); null for every other fee. */
  learner_id: string | null;
  learner_name: string | null;
  learner_admission_no: string | null;
  active: boolean;
  archived_at: string | null;
  /** Learners who opted in (only meaningful for an optional fee). */
  choices_count: number;
  /** The fee's ACTIVE amounts, one per term. */
  items: Array<{ id: string; term_id: string; amount_minor: number }>;
  created_at: string;
  updated_at: string;
}

type FeeRow = {
  id: string;
  name: string;
  category_id: string | null;
  category_name: string | null;
  category_order: number | null;
  frequency: FeeFrequency;
  new_learners_only: boolean;
  optional: boolean;
  source: PublicFee["source"];
  unit_period: UnitPeriod;
  unit_count: number;
  applies_to: FeeScope;
  form_level: number | null;
  education_level: EducationLevel | null;
  learner_id: string | null;
  learner_name: string | null;
  learner_admission_no: string | null;
  active: boolean;
  archived_at: Date | null;
  choices_count: number;
  created_at: Date;
  updated_at: Date;
};

const FEE_SELECT = `SELECT f.id, f.name, f.category_id, c.name AS category_name, c.sort_order AS category_order, f.frequency, f.new_learners_only,
       f.optional, f.source, f.unit_period, f.unit_count, f.applies_to, f.form_level, f.education_level,
       f.learner_id, l.full_name AS learner_name, l.admission_no AS learner_admission_no,
       f.active, f.archived_at, f.created_at, f.updated_at,
       (SELECT count(*)::int FROM finance_fee_choices ch WHERE ch.tenant_id = f.tenant_id AND ch.fee_id = f.id) AS choices_count
  FROM finance_fees f
  LEFT JOIN finance_fee_categories c ON c.tenant_id = f.tenant_id AND c.id = f.category_id
  LEFT JOIN learners l ON l.tenant_id = f.tenant_id AND l.id = f.learner_id`;

function mapFee(r: FeeRow, items: PublicFee["items"]): PublicFee {
  return {
    id: r.id,
    name: r.name,
    category_id: r.category_id,
    category_name: r.category_name,
    category_order: r.category_order,
    frequency: r.frequency,
    new_learners_only: r.new_learners_only,
    optional: r.optional,
    source: r.source,
    unit_period: r.unit_period,
    unit_count: r.unit_count,
    applies_to: r.applies_to,
    form_level: r.form_level,
    education_level: r.education_level,
    learner_id: r.learner_id,
    learner_name: r.learner_name,
    learner_admission_no: r.learner_admission_no,
    active: r.active,
    archived_at: r.archived_at ? r.archived_at.toISOString() : null,
    choices_count: r.choices_count,
    items,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

async function itemsOf(tx: Tx, tenantId: string, feeIds: string[], academicYearId?: string): Promise<Map<string, PublicFee["items"]>> {
  const out = new Map<string, PublicFee["items"]>();
  if (feeIds.length === 0) return out;
  const params: unknown[] = [tenantId, feeIds];
  let yearFilter = "";
  if (academicYearId) {
    params.push(academicYearId);
    yearFilter = ` AND i.term_id IN (SELECT t.id FROM academic_terms t WHERE t.tenant_id = i.tenant_id AND t.academic_year_id = $3)`;
  }
  const res = await tx.query<{ id: string; fee_id: string; term_id: string; amount_minor: string }>(
    `SELECT i.id, i.fee_id, i.term_id, i.amount_minor FROM finance_fee_items i
      WHERE i.tenant_id = $1 AND i.active AND i.fee_id = ANY($2::uuid[])${yearFilter}
      ORDER BY (SELECT t.starts_on FROM academic_terms t WHERE t.tenant_id = i.tenant_id AND t.id = i.term_id),
              (SELECT t.index FROM academic_terms t WHERE t.tenant_id = i.tenant_id AND t.id = i.term_id), i.id`,
    params,
  );
  for (const r of res.rows) {
    const list = out.get(r.fee_id) ?? [];
    list.push({ id: r.id, term_id: r.term_id, amount_minor: toMinor(r.amount_minor) });
    out.set(r.fee_id, list);
  }
  return out;
}

export async function getFee(tx: Tx, input: { tenantId: string; feeId: string; lock?: boolean }): Promise<PublicFee> {
  const res = await tx.query<FeeRow>(`${FEE_SELECT} WHERE f.tenant_id = $1 AND f.id = $2${input.lock ? " FOR UPDATE OF f" : ""}`, [input.tenantId, input.feeId]);
  if (!res.rows[0]) throw notFound("Fee not found");
  const items = await itemsOf(tx, input.tenantId, [input.feeId]);
  return mapFee(res.rows[0], items.get(input.feeId) ?? []);
}

export async function listFees(tx: Tx, input: { tenantId: string; academicYearId?: string; active?: boolean | null }): Promise<PublicFee[]> {
  if (input.academicYearId) {
    const year = await tx.query(`SELECT 1 FROM academic_years WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.academicYearId]);
    if (year.rowCount === 0) throw notFound("Academic year not found");
  }
  const res = await tx.query<FeeRow>(
    `${FEE_SELECT} WHERE f.tenant_id = $1 AND f.active = $2
      ORDER BY (c.id IS NULL), c.sort_order, lower(c.name), lower(f.name), f.id`,
    [input.tenantId, input.active === false ? false : true],
  );
  const items = await itemsOf(tx, input.tenantId, res.rows.map((r) => r.id), input.academicYearId);
  return res.rows.map((r) => mapFee(r, items.get(r.id) ?? []));
}

function checkScope(applies_to: FeeScope, form_level: number | null | undefined): number | null {
  if (applies_to === "form_level") {
    if (form_level === null || form_level === undefined) throw validationError("form_level is required when applies_to is form_level");
    return form_level;
  }
  if (form_level !== null && form_level !== undefined) throw validationError("form_level is only used when applies_to is form_level");
  return null;
}

type Audience = { applies_to: FeeScope; form_level: number | null; education_level: EducationLevel | null; learner_id: string | null };

/**
 * Who pays, as a request states it, checked against the fee as it is (a create passes none). A level is only named with a "one year group"
 * fee and only one that takes that year. A `learner_id` is required with `applies_to = 'learner'` and refused with any other scope.
 * A request that CHANGES who pays (the audience or the year number) and does not name a level means the number-only form: the level is
 * cleared, as a request that changes the paybill and names no account clears the account (migration 181), so an old client that knows no
 * level never keeps a level that no longer fits. A request that moves away from `learner` and names no `learner_id` clears it.
 */
function resolveAudience(
  current: Audience | null,
  input: { applies_to?: FeeScope; form_level?: number | null; education_level?: EducationLevel | null; learner_id?: string | null },
): Audience {
  const applies_to = input.applies_to ?? current?.applies_to;
  if (applies_to === undefined) throw validationError("applies_to is required");
  const form_level = checkScope(applies_to, input.form_level !== undefined ? input.form_level : current?.form_level);
  const moved = current !== null && (applies_to !== current.applies_to || form_level !== current.form_level);
  const education_level = input.education_level !== undefined ? input.education_level : moved || current === null ? null : current.education_level;
  if (education_level !== null) {
    if (applies_to !== "form_level") throw validationError("education_level is only used when applies_to is form_level");
    assertEducationLevelYear(education_level, form_level, null);
  }
  const learner_id =
    input.learner_id !== undefined
      ? input.learner_id
      : applies_to === "learner"
        ? (current?.learner_id ?? null)
        : null;
  if (applies_to === "learner") {
    if (!learner_id) throw validationError("learner_id is required when applies_to is learner");
  } else if (learner_id !== null) {
    throw validationError("learner_id is only used when applies_to is learner");
  }
  return { applies_to, form_level, education_level, learner_id };
}

/** A fee for one learner carries the amount typed for them: never a transport or activity price, and never optional (the learner is chosen). */
const LEARNER_FEE_FIXED = "A fee for one learner must be a fee with an amount (source fixed)";
const LEARNER_FEE_NOT_OPTIONAL = "A fee for one learner cannot be optional";

async function assertLearnerInSchool(tx: Tx, tenantId: string, learnerId: string): Promise<void> {
  const res = await tx.query(`SELECT 1 FROM learners WHERE tenant_id = $1 AND id = $2`, [tenantId, learnerId]);
  if (res.rowCount === 0) throw validationError("learner_id must belong to this school");
}

async function assertCategoryUsable(tx: Tx, tenantId: string, categoryId: string): Promise<void> {
  const res = await tx.query<{ active: boolean }>(`SELECT active FROM finance_fee_categories WHERE tenant_id = $1 AND id = $2`, [tenantId, categoryId]);
  if (!res.rows[0]) throw validationError("category_id must belong to this school");
  if (!res.rows[0].active) throw conflict("That fee category is not active");
}

async function assertTermsInSchool(tx: Tx, tenantId: string, termIds: string[]): Promise<void> {
  if (termIds.length === 0) return;
  const res = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM academic_terms WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, termIds]);
  if (res.rows[0]!.n !== new Set(termIds).size) throw validationError("every term_id must belong to this school");
}

export type FeeAmount = { term_id: string; amount_minor: number | null };

function checkAmounts(amounts: FeeAmount[], allowNull: boolean, source: PublicFee["source"] = "fixed"): void {
  const seen = new Set<string>();
  for (const a of amounts) {
    if (seen.has(a.term_id)) throw validationError("each term_id may appear once in amounts");
    seen.add(a.term_id);
    if (a.amount_minor === null) {
      if (!allowNull) throw validationError("amount_minor is required");
    } else if (source === "transport") {
      // the price of a transport fee comes from the fare bands, so its items carry 0
      if (a.amount_minor !== 0) throw validationError("A transport fee's price comes from the fare bands: send amount_minor 0");
    } else {
      assertWholeShillings(a.amount_minor, "amount_minor");
    }
  }
}

/** Only a transport fee has a unit (per term or per month, and how many); every other fee is one term. A per-term transport fee is one unit. */
function checkUnit(source: PublicFee["source"], period: UnitPeriod, count: number): void {
  if (source !== "transport") {
    if (period !== "term" || count !== 1) throw validationError("unit_period and unit_count are only used by a transport fee");
  } else if (period === "term" && count !== 1) {
    throw validationError("unit_count is only used when unit_period is month");
  }
}

export async function createFee(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    name: string;
    category_id?: string | null;
    frequency: FeeFrequency;
    new_learners_only: boolean;
    optional: boolean;
    applies_to: FeeScope;
    form_level?: number | null;
    /** The level of the year group (with `form_level`), so the fee reaches that level only; left out or null, every class at that year number. */
    education_level?: EducationLevel | null;
    /** The learner a `learner`-scoped custom fee is billed to (migration 206). */
    learner_id?: string | null;
    amounts: Array<{ term_id: string; amount_minor: number }>;
    /** 'fixed' (default), 'transport' (priced from the fare bands) or 'activity' (priced by the activity a learner joins); fixed at creation: a fee's source never changes. */
    source?: PublicFee["source"];
    unit_period?: UnitPeriod;
    unit_count?: number;
    ip?: string | null;
  },
): Promise<PublicFee> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) throw validationError("name must be 1-120 characters");
  const { form_level, education_level, learner_id } = resolveAudience(null, input);
  const source = input.source ?? "fixed";
  const unit_period = input.unit_period ?? "term";
  const unit_count = input.unit_count ?? 1;
  checkUnit(source, unit_period, unit_count);
  if (source === "transport" && input.optional) throw validationError("A transport fee is billed to every rider, so it cannot be optional");
  if (input.optional && source !== "fixed") throw validationError("Only a fixed fee can be optional");
  if (input.applies_to === "learner" && source !== "fixed") throw validationError(LEARNER_FEE_FIXED);
  if (input.optional && input.applies_to === "learner") throw validationError(LEARNER_FEE_NOT_OPTIONAL);
  checkAmounts(input.amounts, false, source);
  if (input.category_id) await assertCategoryUsable(tx, input.tenantId, input.category_id);
  if (learner_id) await assertLearnerInSchool(tx, input.tenantId, learner_id);
  await assertTermsInSchool(tx, input.tenantId, input.amounts.map((a) => a.term_id));
  const fee = await tx.query<{ id: string }>(
    `INSERT INTO finance_fees (tenant_id, name, category_id, frequency, new_learners_only, optional, applies_to, form_level, education_level, learner_id, created_by, source, unit_period, unit_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [input.tenantId, name, input.category_id ?? null, input.frequency, input.new_learners_only, input.optional, input.applies_to, form_level, education_level, learner_id, input.actorUserId, source, unit_period, unit_count],
  );
  const feeId = fee.rows[0]!.id;
  for (const a of input.amounts) {
    await tx.query(
      `INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor, applies_to, form_level, education_level, learner_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [input.tenantId, a.term_id, feeId, name, a.amount_minor, input.applies_to, form_level, education_level, learner_id, input.actorUserId],
    );
  }
  const created = await getFee(tx, { tenantId: input.tenantId, feeId });
  await recordSecurityEvent(tx, {
    eventType: "finance.fee.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      feeId,
      name,
      categoryId: created.category_id,
      frequency: created.frequency,
      newLearnersOnly: created.new_learners_only,
      optional: created.optional,
      appliesTo: created.applies_to,
      formLevel: created.form_level,
      educationLevel: created.education_level,
      ...(created.learner_id ? { learnerId: created.learner_id } : {}),
      source: created.source,
      unitPeriod: created.unit_period,
      unitCount: created.unit_count,
      amounts: created.items.map((i) => ({ termId: i.term_id, amountMinor: i.amount_minor })),
    },
    ip: input.ip,
  });
  return created;
}

type FeeScopeFields = { name?: string; applies_to?: FeeScope; form_level?: number | null; education_level?: EducationLevel | null; learner_id?: string | null };

/**
 * Change what a fee IS (its name and who pays) and copy it onto the fee's active items, in one transaction. Used by PATCH /fees/{id} and by
 * PATCH /fee-items/{id} when that changes a name or scope: an item never carries a name or scope its fee does not.
 */
export async function applyFeeIdentity(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; feeId: string; via: "fee" | "fee_item"; ip?: string | null } & FeeScopeFields,
): Promise<void> {
  const cur = await tx.query<{ name: string; applies_to: FeeScope; form_level: number | null; education_level: EducationLevel | null; learner_id: string | null; active: boolean }>(
    `SELECT name, applies_to, form_level, education_level, learner_id, active FROM finance_fees WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.feeId],
  );
  const c = cur.rows[0];
  if (!c) throw notFound("Fee not found");
  if (!c.active) throw validationError("An archived fee cannot change");
  const name = input.name !== undefined ? input.name.trim() : c.name;
  if (name.length < 1 || name.length > 120) throw validationError("name must be 1-120 characters");
  const { applies_to, form_level, education_level, learner_id } = resolveAudience(c, input);
  if (name === c.name && applies_to === c.applies_to && form_level === c.form_level && education_level === c.education_level && learner_id === c.learner_id) return;
  if (learner_id && learner_id !== c.learner_id) await assertLearnerInSchool(tx, input.tenantId, learner_id);
  await tx.query(`UPDATE finance_fees SET name = $3, applies_to = $4, form_level = $5, education_level = $6, learner_id = $7 WHERE tenant_id = $1 AND id = $2`, [
    input.tenantId,
    input.feeId,
    name,
    applies_to,
    form_level,
    education_level,
    learner_id,
  ]);
  await tx.query(`UPDATE finance_fee_items SET name = $3, applies_to = $4, form_level = $5, education_level = $6, learner_id = $7 WHERE tenant_id = $1 AND fee_id = $2 AND active`, [
    input.tenantId,
    input.feeId,
    name,
    applies_to,
    form_level,
    education_level,
    learner_id,
  ]);
  await recordSecurityEvent(tx, {
    eventType: "finance.fee.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      feeId: input.feeId,
      via: input.via,
      from: { name: c.name, appliesTo: c.applies_to, formLevel: c.form_level, educationLevel: c.education_level, ...(c.learner_id ? { learnerId: c.learner_id } : {}) },
      to: { name, appliesTo: applies_to, formLevel: form_level, educationLevel: education_level, ...(learner_id ? { learnerId: learner_id } : {}) },
    },
    ip: input.ip,
  });
}

export async function updateFee(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    feeId: string;
    name?: string;
    category_id?: string | null;
    frequency?: FeeFrequency;
    new_learners_only?: boolean;
    optional?: boolean;
    applies_to?: FeeScope;
    form_level?: number | null;
    education_level?: EducationLevel | null;
    learner_id?: string | null;
    amounts?: FeeAmount[];
    unit_period?: UnitPeriod;
    unit_count?: number;
    /** Accepted so a client may send back what it read; a fee's source cannot change. */
    source?: PublicFee["source"];
    ip?: string | null;
  },
): Promise<PublicFee> {
  const before = await getFee(tx, { tenantId: input.tenantId, feeId: input.feeId, lock: true });
  if (!before.active) throw validationError("An archived fee cannot change");
  if (input.source !== undefined && input.source !== before.source) throw validationError("A fee's source cannot be changed");
  if (input.amounts) checkAmounts(input.amounts, true, before.source);
  const unit_period = input.unit_period ?? before.unit_period;
  const unit_count = input.unit_count ?? before.unit_count;
  checkUnit(before.source, unit_period, unit_count);
  if (input.category_id && input.category_id !== before.category_id) await assertCategoryUsable(tx, input.tenantId, input.category_id);
  if (input.amounts) await assertTermsInSchool(tx, input.tenantId, input.amounts.map((a) => a.term_id));
  // validated first so a bad scope is refused before anything is written
  const nextAudience = resolveAudience(before, input);
  const nextOptional = input.optional ?? before.optional;
  if (nextOptional && before.source !== "fixed") throw validationError("Only a fixed fee can be optional");
  if (nextAudience.applies_to === "learner" && before.source !== "fixed") throw validationError(LEARNER_FEE_FIXED);
  if (nextOptional && nextAudience.applies_to === "learner") throw validationError(LEARNER_FEE_NOT_OPTIONAL);

  await applyFeeIdentity(tx, { ...input, via: "fee" });
  const category_id = input.category_id !== undefined ? input.category_id : before.category_id;
  const frequency = input.frequency ?? before.frequency;
  const new_learners_only = input.new_learners_only ?? before.new_learners_only;
  const optional = nextOptional;
  if (
    category_id !== before.category_id ||
    frequency !== before.frequency ||
    new_learners_only !== before.new_learners_only ||
    optional !== before.optional ||
    unit_period !== before.unit_period ||
    unit_count !== before.unit_count
  ) {
    await tx.query(
      `UPDATE finance_fees SET category_id = $3, frequency = $4, new_learners_only = $5, optional = $6, unit_period = $7, unit_count = $8 WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.feeId, category_id, frequency, new_learners_only, optional, unit_period, unit_count],
    );
    await recordSecurityEvent(tx, {
      eventType: "finance.fee.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        feeId: input.feeId,
        via: "fee",
        from: { categoryId: before.category_id, frequency: before.frequency, newLearnersOnly: before.new_learners_only, optional: before.optional, unitPeriod: before.unit_period, unitCount: before.unit_count },
        to: { categoryId: category_id, frequency, newLearnersOnly: new_learners_only, optional, unitPeriod: unit_period, unitCount: unit_count },
      },
      ip: input.ip,
    });
  }

  if (input.amounts && input.amounts.length > 0) {
    const fee = await tx.query<{ name: string; applies_to: FeeScope; form_level: number | null; education_level: EducationLevel | null; learner_id: string | null }>(
      `SELECT name, applies_to, form_level, education_level, learner_id FROM finance_fees WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.feeId],
    );
    const f = fee.rows[0]!;
    const changes: Array<{ termId: string; from: number | null; to: number | null }> = [];
    for (const a of input.amounts) {
      const existing = await tx.query<{ id: string; amount_minor: string }>(
        `SELECT id, amount_minor FROM finance_fee_items WHERE tenant_id = $1 AND fee_id = $2 AND term_id = $3 AND active FOR UPDATE`,
        [input.tenantId, input.feeId, a.term_id],
      );
      const row = existing.rows[0];
      const from = row ? toMinor(row.amount_minor) : null;
      if (a.amount_minor === null) {
        if (!row) continue;
        await tx.query(`UPDATE finance_fee_items SET active = false, archived_at = now() WHERE tenant_id = $1 AND id = $2`, [input.tenantId, row.id]);
      } else if (row) {
        if (from === a.amount_minor) continue;
        await tx.query(`UPDATE finance_fee_items SET amount_minor = $3 WHERE tenant_id = $1 AND id = $2`, [input.tenantId, row.id, a.amount_minor]);
      } else {
        try {
          await tx.query(
            `INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor, applies_to, form_level, education_level, learner_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [input.tenantId, a.term_id, input.feeId, f.name, a.amount_minor, f.applies_to, f.form_level, f.education_level, f.learner_id, input.actorUserId],
          );
        } catch (err) {
          if (pgCode(err) === "23505") throw conflict("This fee already has an amount for that term");
          throw err;
        }
      }
      changes.push({ termId: a.term_id, from, to: a.amount_minor });
    }
    if (changes.length > 0) {
      await recordSecurityEvent(tx, {
        eventType: "finance.fee.updated",
        actorUserId: input.actorUserId,
        tenantId: input.tenantId,
        detail: { feeId: input.feeId, via: "fee", amounts: changes },
        ip: input.ip,
      });
    }
  }
  return getFee(tx, { tenantId: input.tenantId, feeId: input.feeId });
}

export async function archiveFee(tx: Tx, input: { tenantId: string; actorUserId: string; feeId: string; ip?: string | null }): Promise<PublicFee> {
  const current = await getFee(tx, { tenantId: input.tenantId, feeId: input.feeId, lock: true });
  if (!current.active) return current;
  // billing reads items: every active item goes with the fee
  const items = await tx.query(`UPDATE finance_fee_items SET active = false, archived_at = now() WHERE tenant_id = $1 AND fee_id = $2 AND active`, [input.tenantId, input.feeId]);
  await tx.query(`UPDATE finance_fees SET active = false, archived_at = now() WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.feeId]);
  await recordSecurityEvent(tx, {
    eventType: "finance.fee.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { feeId: input.feeId, name: current.name, itemsArchived: items.rowCount ?? 0 },
    ip: input.ip,
  });
  return getFee(tx, input);
}

// ------------------------------------------------------------------------------------------------ choices

export interface PublicFeeChoice {
  learner_id: string;
  admission_no: string;
  full_name: string;
  created_at: string;
}

export async function listFeeChoices(
  tx: Tx,
  input: { tenantId: string; feeId: string; page: PageInput },
): Promise<Page<PublicFeeChoice>> {
  await getFee(tx, { tenantId: input.tenantId, feeId: input.feeId });
  const out = await pageQuery<{ id: string; learner_id: string; admission_no: string; full_name: string; created_at: Date }>(
    tx,
    `SELECT ch.learner_id AS id, ch.learner_id, l.admission_no, l.full_name, ch.created_at
       FROM finance_fee_choices ch JOIN learners l ON l.tenant_id = ch.tenant_id AND l.id = ch.learner_id
      WHERE ch.tenant_id = $1 AND ch.fee_id = $2`,
    [input.tenantId, input.feeId],
    { name: "fee_choices", expr: "lower(q.full_name)", type: "text", dir: "asc" },
    input.page,
  );
  return {
    items: out.rows.map((r) => ({ learner_id: r.learner_id, admission_no: r.admission_no, full_name: r.full_name, created_at: r.created_at.toISOString() })),
    page: out.page,
  };
}

export async function putFeeChoices(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; feeId: string; add: string[]; remove: string[]; ip?: string | null },
): Promise<{ fee_id: string; added: number; removed: number; choices_count: number }> {
  const add = [...new Set(input.add)];
  const remove = [...new Set(input.remove)];
  if (add.length !== input.add.length || remove.length !== input.remove.length) throw validationError("a learner may appear once in add and once in remove");
  if (add.length + remove.length > MAX_CHOICE_IDS) throw validationError(`at most ${MAX_CHOICE_IDS} learner ids a call`);
  if (add.some((id) => remove.includes(id))) throw validationError("a learner cannot be in both add and remove");
  const fee = await getFee(tx, { tenantId: input.tenantId, feeId: input.feeId, lock: true });
  if (!fee.optional || fee.source !== "fixed") throw conflict("Choices are only recorded for an optional fee");
  if (!fee.active && add.length > 0) throw conflict("An archived fee takes no new choices");
  if (add.length > 0) {
    const known = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM learners WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [input.tenantId, add]);
    if (known.rows[0]!.n !== add.length) throw validationError("every learner id in add must belong to this school");
  }
  let added = 0;
  let removed = 0;
  if (remove.length > 0) {
    const done = await tx.query(`DELETE FROM finance_fee_choices WHERE tenant_id = $1 AND fee_id = $2 AND learner_id = ANY($3::uuid[])`, [input.tenantId, input.feeId, remove]);
    removed = done.rowCount ?? 0;
  }
  if (add.length > 0) {
    const done = await tx.query(
      `INSERT INTO finance_fee_choices (tenant_id, learner_id, fee_id, created_by)
       SELECT $1, u.id, $2, $3 FROM unnest($4::uuid[]) AS u (id)
       ON CONFLICT (tenant_id, learner_id, fee_id) DO NOTHING`,
      [input.tenantId, input.feeId, input.actorUserId, add],
    );
    added = done.rowCount ?? 0;
  }
  const count = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM finance_fee_choices WHERE tenant_id = $1 AND fee_id = $2`, [input.tenantId, input.feeId]);
  if (added > 0 || removed > 0) {
    await recordSecurityEvent(tx, {
      eventType: "finance.fee_choices.changed",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { feeId: input.feeId, added, removed },
      ip: input.ip,
    });
  }
  return { fee_id: input.feeId, added, removed, choices_count: count.rows[0]!.n };
}
