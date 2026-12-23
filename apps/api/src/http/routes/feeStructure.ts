import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import {
  archiveFee,
  createFee,
  createFeeCategory,
  getFee,
  listFeeCategories,
  listFeeChoices,
  listFees,
  putFeeChoices,
  updateFee,
  updateFeeCategory,
} from "../../modules/finance/fees.js";
import { planTermBilling, previewOf } from "../../modules/finance/billingPlan.js";
import { previewMissedFees } from "../../modules/finance/missedFees.js";
import { MAX_BAND_MINOR, createFareBand, listFareBands, updateFareBand } from "../../modules/finance/fareBands.js";
import { feeStructureReport } from "../../modules/finance/feeStructureReport.js";
import { validationError } from "../errors.js";
import { assertUuid, inTenant, optionalBool, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

/**
 * Fee structure (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 1): categories, fees, choices and the billing preview.
 * Registered next to the finance routes; the same permissions: `resource.finance.read` to read, `resource.finance.write` to change.
 */

/** A fee amount: 0 is allowed for a transport fee (its price comes from the fare bands); the module demands more than 0 of every other fee. */
const FeeMinor = z.number().int().min(0).max(100_000_000_000);
const BandMinor = z.number().int().positive().max(MAX_BAND_MINOR);
const UnitPeriod = z.enum(["term", "month"]);
const UnitCount = z.number().int().min(1).max(12);
const Scope = z.enum(["all", "boarders", "day", "form_level", "learner"]);
const FormLevel = z.number().int().min(1).max(12).nullable().optional();
/** The level of the year group a "one year group" fee names (migration 187); with `form_level`. Omitted or null: every class at that year number. */
const AudienceLevel = z
  .enum(["playgroup", "pre_primary", "primary", "junior_secondary", "senior_school", "secondary"])
  .nullable()
  .optional()
  .describe("With `form_level`: the level of the year group, so the fee reaches that level only. Omitted or `null`: every class at that year number. A request that changes who pays and names no level clears it.");
/** The learner a custom fee targets (migration 206); required with `applies_to: 'learner'`. */
const LearnerId = z
  .guid()
  .nullable()
  .optional()
  .describe("With `applies_to: 'learner'`: the learner this custom fee is billed to. Omitted or `null` for any other audience.");
/** The most fees one missed-fees preview or run names. */
export const MAX_MISSED_FEES = 100;
/** The kinds of fee a request may name (POST creates one; PATCH only accepts the fee's own, a source never changes). */
const FEE_SOURCES = ["fixed", "transport", "activity"] as const;
const FeeSourceField = z.enum(FEE_SOURCES).optional();

const FeeCategoryBody = z.strictObject({
  name: z.string().min(1).max(80),
  sort_order: z.number().int().min(-1_000_000).max(1_000_000).optional(),
});
const FeeCategoryPatch = z
  .strictObject({
    name: z.string().min(1).max(80).optional(),
    sort_order: z.number().int().min(-1_000_000).max(1_000_000).optional(),
    active: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field" });
/** One term's prices on a fare band: the WHOLE state of that term. A price left out or null is the band's usual price; both empty clears the term (migration 190). */
const BandTermPrice = z.strictObject({
  term_id: z.guid(),
  two_way_minor: BandMinor.nullable().optional(),
  one_way_minor: BandMinor.nullable().optional(),
});
const BandTermPrices = z
  .array(BandTermPrice)
  .max(48)
  .optional()
  .describe("The terms whose price differs from the band's usual price. Each entry is the whole state of that term: a price left out or `null` is the usual price for that way of travelling, and an entry with both empty goes back to the usual prices. Terms not named are left as they are.");
const FareBandBody = z.strictObject({
  name: z.string().min(1).max(80),
  areas: z.string().max(1000).optional(),
  two_way_minor: BandMinor,
  one_way_minor: BandMinor.nullable().optional(),
  term_prices: BandTermPrices,
});
const FareBandPatch = z
  .strictObject({
    name: z.string().min(1).max(80).optional(),
    areas: z.string().max(1000).optional(),
    two_way_minor: BandMinor.optional(),
    one_way_minor: BandMinor.nullable().optional(),
    active: z.boolean().optional(),
    term_prices: BandTermPrices,
  })
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field" });
const FeeBody = z.strictObject({
  name: z.string().min(1).max(120),
  category_id: z.guid().nullable().optional(),
  frequency: z.enum(["term", "year", "one_off"]).optional(),
  new_learners_only: z.boolean().optional(),
  optional: z.boolean().optional(),
  unit_period: UnitPeriod.optional(),
  unit_count: UnitCount.optional(),
  applies_to: Scope,
  form_level: FormLevel,
  education_level: AudienceLevel,
  learner_id: LearnerId,
  source: FeeSourceField,
  amounts: z.array(z.strictObject({ term_id: z.guid(), amount_minor: FeeMinor })).max(24),
});
const FeePatch = z
  .strictObject({
    name: z.string().min(1).max(120).optional(),
    category_id: z.guid().nullable().optional(),
    frequency: z.enum(["term", "year", "one_off"]).optional(),
    new_learners_only: z.boolean().optional(),
    optional: z.boolean().optional(),
    unit_period: UnitPeriod.optional(),
    unit_count: UnitCount.optional(),
    applies_to: Scope.optional(),
    form_level: FormLevel,
    education_level: AudienceLevel,
    learner_id: LearnerId,
    source: FeeSourceField,
    amounts: z.array(z.strictObject({ term_id: z.guid(), amount_minor: FeeMinor.nullable() })).max(24).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field" });
const FeeChoicesBody = z
  .strictObject({
    add: z.array(z.guid()).max(500).optional(),
    remove: z.array(z.guid()).max(500).optional(),
  })
  .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, { message: "at least one learner id" });

const T = "/v1/tenants/{tenantId}/finance";
/** Request bodies by OpenAPI operation key; merged into FINANCE_REQUEST_SCHEMAS (routes/finance.ts), compared with the spec by test/openapi.stage11.contract.test.ts. */
export const FEE_STRUCTURE_REQUEST_SCHEMAS = {
  [`POST ${T}/fee-categories`]: FeeCategoryBody,
  [`PATCH ${T}/fee-categories/{categoryId}`]: FeeCategoryPatch,
  [`POST ${T}/fees`]: FeeBody,
  [`PATCH ${T}/fees/{feeId}`]: FeePatch,
  [`PUT ${T}/fees/{feeId}/choices`]: FeeChoicesBody,
  [`POST ${T}/transport/fare-bands`]: FareBandBody,
  [`PATCH ${T}/transport/fare-bands/{bandId}`]: FareBandPatch,
} as const;

const P = "/v1/tenants/:tenantId/finance";
const READ = "resource.finance.read" as const;
const WRITE = "resource.finance.write" as const;

export async function registerFeeStructureRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  // ------------------------------------------------------------------ categories
  app.get(`${P}/fee-categories`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { fee_categories: await listFeeCategories(tx, { tenantId: params.tenantId }) };
    });
  });

  app.post(`${P}/fee-categories`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(FeeCategoryBody, request.body, "name is required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { fee_category: await createFeeCategory(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body, ip }) };
    });
    return reply.status(201).send(out);
  });

  app.patch(`${P}/fee-categories/:categoryId`, async (request) => {
    const params = request.params as { tenantId: string; categoryId: string };
    assertUuid(params.categoryId, "categoryId");
    const body = parseOrThrow(FeeCategoryPatch, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { fee_category: await updateFeeCategory(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, categoryId: params.categoryId, ...body, ip }) };
    });
  });

  // ------------------------------------------------------------------ fees
  app.get(`${P}/fees`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return {
        fees: await listFees(tx, {
          tenantId: params.tenantId,
          academicYearId: optionalUuid(q.academic_year_id, "academic_year_id"),
          active: optionalBool(q.active, "active"),
        }),
      };
    });
  });

  app.post(`${P}/fees`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(FeeBody, request.body, "name, applies_to and amounts are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: `POST ${P}/fees`,
        fingerprintInput: { params, body },
        status: 201,
        execute: async () => {
          const fee = await createFee(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            name: body.name,
            category_id: body.category_id,
            frequency: body.frequency ?? "term",
            new_learners_only: body.new_learners_only ?? false,
            optional: body.optional ?? false,
            source: body.source,
            unit_period: body.unit_period,
            unit_count: body.unit_count,
            applies_to: body.applies_to,
            form_level: body.form_level,
            education_level: body.education_level,
            learner_id: body.learner_id,
            amounts: body.amounts,
            ip,
          });
          return { value: { fee }, resourceType: "fee", resourceId: fee.id };
        },
        replay: async (_t, id) => ({ fee: await getFee(tx, { tenantId: params.tenantId, feeId: id }) }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.patch(`${P}/fees/:feeId`, async (request) => {
    const params = request.params as { tenantId: string; feeId: string };
    assertUuid(params.feeId, "feeId");
    const body = parseOrThrow(FeePatch, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { fee: await updateFee(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, feeId: params.feeId, ...body, ip }) };
    });
  });

  app.post(`${P}/fees/:feeId/archive`, async (request) => {
    const params = request.params as { tenantId: string; feeId: string };
    assertUuid(params.feeId, "feeId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { fee: await archiveFee(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, feeId: params.feeId, ip }) };
    });
  });

  // ------------------------------------------------------------------ transport fare bands (slice 2): the price list; money, so finance read / write
  app.get(`${P}/transport/fare-bands`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { fare_bands: await listFareBands(tx, { tenantId: params.tenantId, active: optionalBool(q.active, "active") }) };
    });
  });

  app.post(`${P}/transport/fare-bands`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(FareBandBody, request.body, "name and two_way_minor are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { fare_band: await createFareBand(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body, ip }) };
    });
    return reply.status(201).send(out);
  });

  app.patch(`${P}/transport/fare-bands/:bandId`, async (request) => {
    const params = request.params as { tenantId: string; bandId: string };
    assertUuid(params.bandId, "bandId");
    const body = parseOrThrow(FareBandPatch, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { fare_band: await updateFareBand(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, bandId: params.bandId, ...body, ip }) };
    });
  });

  // ------------------------------------------------------------------ choices
  app.get(`${P}/fees/:feeId/choices`, async (request) => {
    const params = request.params as { tenantId: string; feeId: string };
    assertUuid(params.feeId, "feeId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const out = await listFeeChoices(tx, { tenantId: params.tenantId, feeId: params.feeId, page });
      return { choices: out.items, page: out.page };
    });
  });

  app.put(`${P}/fees/:feeId/choices`, async (request) => {
    const params = request.params as { tenantId: string; feeId: string };
    assertUuid(params.feeId, "feeId");
    const body = parseOrThrow(FeeChoicesBody, request.body, "add and remove take at most 500 learner ids together");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return {
        fee_choices: await putFeeChoices(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          feeId: params.feeId,
          add: body.add ?? [],
          remove: body.remove ?? [],
          ip,
        }),
      };
    });
  });

  // ------------------------------------------------------------------ billing preview: the planner billTerm uses, nothing written
  app.get(`${P}/terms/:termId/billing-preview`, async (request) => {
    const params = request.params as { tenantId: string; termId: string };
    assertUuid(params.termId, "termId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const plan = await planTermBilling(tx, { tenantId: params.tenantId, termId: params.termId });
      return { billing_preview: previewOf(plan) };
    });
  });

  // ------------------------------------------------------------------ missed fees preview (migration 195): what a term's invoices are missing, nothing written
  app.get(`${P}/terms/:termId/missed-fees-preview`, async (request) => {
    const params = request.params as { tenantId: string; termId: string };
    assertUuid(params.termId, "termId");
    const raw = (request.query as Record<string, unknown>).fee_ids;
    let feeIds: string[] | undefined;
    if (typeof raw === "string" && raw !== "") {
      feeIds = raw.split(",");
      if (feeIds.length > MAX_MISSED_FEES) throw validationError(`fee_ids takes at most ${MAX_MISSED_FEES} ids`);
      for (const id of feeIds) assertUuid(id, "fee_ids");
    } else if (raw !== undefined && raw !== "") {
      throw validationError("fee_ids must be a comma-separated list of UUIDs");
    }
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { missed_fees_preview: await previewMissedFees(tx, { tenantId: params.tenantId, termId: params.termId, ...(feeIds ? { feeIds } : {}) }) };
    });
  });

  // ------------------------------------------------------------------ report: what a term BILLED per category and per fee
  app.get(`${P}/reports/fee-structure`, async (request) => {
    const params = request.params as { tenantId: string };
    const termId = optionalUuid((request.query as Record<string, unknown>).term_id, "term_id");
    if (!termId) throw validationError("term_id is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { fee_structure_report: await feeStructureReport(tx, { tenantId: params.tenantId, termId }) };
    });
  });
}
