import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import {
  createUniformItem,
  listUniformItems,
  listUniformSaleBatch,
  listUniformSales,
  sellUniform,
  uniformReport,
  updateUniformItem,
  voidUniformSale,
} from "../../modules/finance/uniform.js";
import { getInvoice } from "../../modules/finance/invoices.js";
import { billUniformOrdersNow, cancelUniformOrder, listUniformOrders, putLearnerUniformOrders } from "../../modules/finance/uniformOrders.js";
import { calendarDateString } from "../schemas.js";
import { validationError } from "../errors.js";
import { assertUuid, inTenant, optionalBool, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

/**
 * Uniform (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4): the price list, sales that go on a learner's invoice as a charge, and the
 * uniform report. Registered next to the finance routes. The bursar sells uniform (owner decision, to be confirmed): reading needs
 * `resource.finance.read`, selling, voiding a sale and managing the price list need `resource.finance.write`. Amounts come only from
 * the price list. Manual charges (`POST /invoices/{invoiceId}/charges`, any amount) stay `resource.finance.administer`.
 */

const Minor = z.number().int().positive().max(100_000_000_000);
const Scope = z.enum(["all", "form_level"]);
const FormLevel = z.number().int().min(1).max(12).nullable().optional();
/** The level of the year group a "one year group" item names (migration 189); with `form_level`. Omitted or null: every class at that year number. */
const AudienceLevel = z
  .enum(["playgroup", "pre_primary", "primary", "junior_secondary", "senior_school", "secondary"])
  .nullable()
  .optional()
  .describe("With `form_level`: the level of the year group, so the item is sold to that level only. Omitted or `null`: every class at that year number. A request that changes who it is for and names no level clears it.");
const SizeLabel = z.string().max(20).nullable().optional();

const UniformItemBody = z.strictObject({
  name: z.string().min(1).max(80),
  size_label: SizeLabel,
  price_minor: Minor,
  applies_to: Scope,
  form_level: FormLevel,
  education_level: AudienceLevel,
});
const UniformItemPatch = z
  .strictObject({
    name: z.string().min(1).max(80).optional(),
    size_label: SizeLabel,
    price_minor: Minor.optional(),
    applies_to: Scope.optional(),
    form_level: FormLevel,
    education_level: AudienceLevel,
    active: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field" });
const UniformSaleBody = z.strictObject({
  learner_id: z.guid(),
  lines: z
    .array(z.strictObject({ uniform_item_id: z.guid(), quantity: z.number().int().min(1).max(20) }))
    .min(1)
    .max(30),
});
const UniformVoidBody = z.strictObject({ reason: z.string().min(3).max(300) });
/** The WHOLE set of waiting orders a learner is to have: an item left out is cancelled, an empty list cancels them all. */
const UniformOrderPut = z.strictObject({
  lines: z.array(z.strictObject({ uniform_item_id: z.guid(), quantity: z.number().int().min(1).max(20) })).max(30),
});
const OrderStatus = z.enum(["waiting", "billed", "cancelled"]);

const T = "/v1/tenants/{tenantId}/finance";
/** Request bodies by OpenAPI operation key; merged into FINANCE_REQUEST_SCHEMAS (routes/finance.ts), compared with the spec by test/openapi.stage11.contract.test.ts. */
export const UNIFORM_REQUEST_SCHEMAS = {
  [`POST ${T}/uniform/items`]: UniformItemBody,
  [`PATCH ${T}/uniform/items/{itemId}`]: UniformItemPatch,
  [`POST ${T}/uniform/sales`]: UniformSaleBody,
  [`POST ${T}/uniform/sales/{saleId}/void`]: UniformVoidBody,
  [`PUT ${T}/uniform/orders/learners/{learnerId}`]: UniformOrderPut,
} as const;

const P = "/v1/tenants/:tenantId/finance";
const READ = "resource.finance.read" as const;
const WRITE = "resource.finance.write" as const;

export async function registerUniformRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  // ------------------------------------------------------------------ price list
  app.get(`${P}/uniform/items`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return {
        uniform_items: await listUniformItems(tx, { tenantId: params.tenantId, active: optionalBool(q.active, "active"), learnerId: optionalUuid(q.learner_id, "learner_id") }),
      };
    });
  });

  app.post(`${P}/uniform/items`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(UniformItemBody, request.body, "name, price_minor and applies_to are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { uniform_item: await createUniformItem(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body, ip }) };
    });
    return reply.status(201).send(out);
  });

  app.patch(`${P}/uniform/items/:itemId`, async (request) => {
    const params = request.params as { tenantId: string; itemId: string };
    assertUuid(params.itemId, "itemId");
    const body = parseOrThrow(UniformItemPatch, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { uniform_item: await updateUniformItem(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, itemId: params.itemId, ...body, ip }) };
    });
  });

  // ------------------------------------------------------------------ sales
  // The learner's own live invoice for the current term takes the charge. An Idempotency-Key makes a double click safe: the replay
  // answers the same lines (re-read by their batch) and the invoice as it is now.
  app.post(`${P}/uniform/sales`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(UniformSaleBody, request.body, "learner_id and lines (uniform_item_id and quantity 1-20) are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: `POST ${P}/uniform/sales`,
        fingerprintInput: { params, body },
        status: 201,
        execute: async () => {
          const sold = await sellUniform(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, learner_id: body.learner_id, lines: body.lines, ip });
          return { value: { uniform_sales: sold.sales, invoice: sold.invoice }, resourceType: "uniform_sale_batch", resourceId: sold.batch_id };
        },
        replay: async (_t, id) => {
          const sales = await listUniformSaleBatch(tx, { tenantId: params.tenantId, batchId: id });
          if (sales.length === 0) return null;
          return { uniform_sales: sales, invoice: await getInvoice(tx, { tenantId: params.tenantId, invoiceId: sales[0]!.invoice_id }) };
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get(`${P}/uniform/sales`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const out = await listUniformSales(tx, {
        tenantId: params.tenantId,
        learnerId: optionalUuid(q.learner_id, "learner_id"),
        invoiceId: optionalUuid(q.invoice_id, "invoice_id"),
        termId: optionalUuid(q.term_id, "term_id"),
        voided: optionalBool(q.voided, "voided"),
        page,
      });
      return { uniform_sales: out.items, page: out.page };
    });
  });

  app.post(`${P}/uniform/sales/:saleId/void`, async (request) => {
    const params = request.params as { tenantId: string; saleId: string };
    assertUuid(params.saleId, "saleId");
    const body = parseOrThrow(UniformVoidBody, request.body, "reason is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      const out = await voidUniformSale(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, saleId: params.saleId, reason: body.reason, ip });
      return { uniform_sale: out.sale, invoice: out.invoice };
    });
  });

  // ------------------------------------------------------------------ orders (migration 191)
  // Uniform chosen for a learner before it is billed: billed by the next Bill term run for the current term, or at once with "bill" for a learner
  // who already has an invoice. Reading needs the Finance read right; choosing, cancelling and billing need the Finance write right.
  app.get(`${P}/uniform/orders`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    const page = pageFrom(request);
    const status = q.status === undefined || q.status === "" ? null : OrderStatus.safeParse(q.status);
    if (status && !status.success) throw validationError("status must be waiting, billed or cancelled");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const out = await listUniformOrders(tx, {
        tenantId: params.tenantId,
        learnerId: optionalUuid(q.learner_id, "learner_id"),
        status: status ? status.data : null,
        page,
      });
      return { uniform_orders: out.items, page: out.page };
    });
  });

  app.put(`${P}/uniform/orders/learners/:learnerId`, async (request) => {
    const params = request.params as { tenantId: string; learnerId: string };
    assertUuid(params.learnerId, "learnerId");
    const body = parseOrThrow(UniformOrderPut, request.body, "lines (uniform_item_id and quantity 1-20) is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { uniform_orders: await putLearnerUniformOrders(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, learner_id: params.learnerId, lines: body.lines, ip }) };
    });
  });

  app.post(`${P}/uniform/orders/:orderId/cancel`, async (request) => {
    const params = request.params as { tenantId: string; orderId: string };
    assertUuid(params.orderId, "orderId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { uniform_order: await cancelUniformOrder(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, orderId: params.orderId, ip }) };
    });
  });

  // Bill what is waiting for a learner onto their live invoice for the current term (what a term run does for a learner it bills). An
  // Idempotency-Key makes a double click safe, as for a sale: the replay answers the same lines and the invoice as it is now.
  app.post(`${P}/uniform/orders/learners/:learnerId/bill`, async (request, reply) => {
    const params = request.params as { tenantId: string; learnerId: string };
    assertUuid(params.learnerId, "learnerId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: `POST ${P}/uniform/orders/learners/:learnerId/bill`,
        fingerprintInput: { params },
        status: 201,
        execute: async () => {
          const sold = await billUniformOrdersNow(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, learner_id: params.learnerId, ip });
          return { value: { uniform_sales: sold.sales, invoice: sold.invoice }, resourceType: "uniform_sale_batch", resourceId: sold.batch_id };
        },
        replay: async (_t, id) => {
          const sales = await listUniformSaleBatch(tx, { tenantId: params.tenantId, batchId: id });
          if (sales.length === 0) return null;
          return { uniform_sales: sales, invoice: await getInvoice(tx, { tenantId: params.tenantId, invoiceId: sales[0]!.invoice_id }) };
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // ------------------------------------------------------------------ report
  app.get(`${P}/reports/uniform`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    const day = (value: unknown, field: string): string | undefined => {
      if (value === undefined || value === null || value === "") return undefined;
      const parsed = calendarDateString.safeParse(value);
      if (!parsed.success) throw validationError(`${field} must be a calendar date (YYYY-MM-DD)`);
      return parsed.data;
    };
    const from = day(q.from, "from");
    const to = day(q.to, "to");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { uniform_report: await uniformReport(tx, { tenantId: params.tenantId, from, to }) };
    });
  });
}
