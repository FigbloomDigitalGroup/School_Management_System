import type { FastifyInstance } from "fastify";
import { calendarDateString } from "../schemas.js";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import type { Tx } from "../../db/sql.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import {
  assertValidCalendarDate,
  closeInventoryIssue,
  createInventoryItem,
  getInventoryItem,
  issueInventoryItem,
  listInventoryItems,
  listMyOpenIssues,
  listOpenIssues,
  retireInventoryItem,
  unretireInventoryItem,
  updateInventoryItem,
} from "../../modules/inventory/inventory.js";
import { listStockMovements, MOVEMENT_KINDS, recordStockMovement, stockLevels } from "../../modules/inventory/stock.js";
import {
  REPORT_BUCKETS,
  stockCostPerMeal,
  stockFlags,
  stockHeadcount,
  stockLedger,
  stockSpendByMonth,
  stockUsage,
  type ReportBucket,
} from "../../modules/inventory/stockReports.js";
import { withSystemTenantTransaction } from "../../db/systemTenantTransaction.js";
import { AppError, notFound, validationError } from "../errors.js";
import { assertSharedBloomRateLimit, getBloomAiProvider } from "../../modules/ai/bloomProvider.js";
import { stockFlagsForAi, stockInsightsPrompt, stockInsightsRange, StockInsightsResponseSchema, stockLevelsForAi } from "../../modules/ai/stockInsights.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { schoolToday } from "../../modules/tenancy/schoolClock.js";
import { assertUuid, inTenant, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

const ItemBody = z.strictObject({
  name: z.string().min(1).max(160),
  category: z.enum([
    "textbooks",
    "furniture",
    "lab_equipment",
    "sports",
    "ict",
    "uniforms",
    "music",
    "kitchen",
    "stationery",
    "tools",
    "medical",
    "other",
  ]),
  tracking: z.enum(["asset", "stock"]),
  // a stock line may start at 0 (a consumable before its first delivery); an asset is always 1
  quantity: z.number().int().min(0).max(2147483647).optional(),
  asset_tag: z.string().min(1).max(80).nullable().optional(),
  condition: z.enum(["new", "good", "fair", "poor", "broken"]).optional(),
  location: z.string().max(120).nullable().optional(),
  // migration 115 (docs/INVENTORY-STOCK.md): stock lines only
  unit: z.string().min(1).max(20).nullable().optional(),
  consumable: z.boolean().optional(),
  reorder_level: z.number().int().min(0).max(2147483647).nullable().optional(),
  purchased_on: calendarDateString.nullable().optional(),
  unit_cost_cents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});
const ItemPatch = z.strictObject({
  name: z.string().min(1).max(160).optional(),
  category: z.enum(["textbooks", "furniture", "lab_equipment", "sports", "ict", "uniforms", "music", "kitchen", "stationery", "tools", "medical", "other"]).optional(),
  asset_tag: z.string().min(1).max(80).nullable().optional(),
  condition: z.enum(["new", "good", "fair", "poor", "broken"]).optional(),
  location: z.string().max(120).nullable().optional(),
  purchased_on: calendarDateString.nullable().optional(),
  unit_cost_cents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  unit: z.string().min(1).max(20).nullable().optional(),
  consumable: z.boolean().optional(),
  reorder_level: z.number().int().min(0).max(2147483647).nullable().optional(),
}).refine((body) => Object.keys(body).length > 0, "At least one item field is required");

/** One delivery, a day's use, waste, or a stock-take correction (docs/INVENTORY-STOCK.md). The sign rules are in the module. */
const MovementBody = z.strictObject({
  item_id: z.guid(),
  kind: z.enum(MOVEMENT_KINDS),
  quantity: z.number().int().min(-2147483648).max(2147483647),
  occurred_on: calendarDateString.optional(),
  unit_cost_cents: z.number().int().min(0).nullable().optional(),
  supplier: z.string().max(160).nullable().optional(),
  reference: z.string().max(80).nullable().optional(),
  purpose: z.string().max(120).nullable().optional(),
  meals_served: z.number().int().min(0).max(2147483647).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
});

/** An optional YYYY-MM-DD query value: absent or empty is no filter. */
function optionalDate(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw validationError(`${field} must be YYYY-MM-DD`);
  assertValidCalendarDate(value, field);
  return value;
}

/** A required YYYY-MM-DD query value. */
function requiredDate(value: unknown, field: string): string {
  const day = optionalDate(value, field);
  if (!day) throw validationError(`${field} is required (YYYY-MM-DD)`);
  return day;
}

/** The report bucket: day, week (from Monday), month or year; `fallback` when absent. */
function bucketFrom(value: unknown, fallback: ReportBucket): ReportBucket {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string" && (REPORT_BUCKETS as readonly string[]).includes(value)) return value as ReportBucket;
  throw validationError("bucket must be day, week, month or year");
}

const IssueBody = z.strictObject({
  item_id: z.guid(),
  learner_id: z.guid().nullable().optional(),
  holder_user_id: z.guid().nullable().optional(),
  quantity: z.number().int().positive().optional(),
  due_on: calendarDateString.nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
});

function issueStatusFilter(value: unknown): "all" | "out" | "returned" | "damaged" | "lost" {
  if (value === undefined || value === null || value === "") return "out";
  if (typeof value === "string" && ["all", "out", "returned", "damaged", "lost"].includes(value)) {
    return value as "all" | "out" | "returned" | "damaged" | "lost";
  }
  throw validationError("status must be all, out, returned, damaged or lost");
}

const CloseBody = z.strictObject({
  status: z.enum(["returned", "damaged", "lost"]),
  returned_condition: z.enum(["new", "good", "fair", "poor", "broken"]).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
});

const StockInsightsBody = z.strictObject({
  from: calendarDateString,
  to: calendarDateString,
});

export const INVENTORY_STOCK_REQUEST_SCHEMAS = {
  "POST /v1/tenants/{tenantId}/inventory/items": ItemBody,
  "PATCH /v1/tenants/{tenantId}/inventory/items/{itemId}": ItemPatch,
  "POST /v1/tenants/{tenantId}/inventory/issues": IssueBody,
  "POST /v1/tenants/{tenantId}/inventory/movements": MovementBody,
  "POST /v1/tenants/{tenantId}/inventory/stock-insights": StockInsightsBody,
} as const;

const P = "/v1/tenants/:tenantId/inventory";

export async function registerInventoryRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post(`${P}/items`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(ItemBody, request.body, "name, category and tracking are required");
    const item = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return createInventoryItem(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body });
    });
    return reply.status(201).send({ item });
  });

  app.get(`${P}/items`, async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      return listInventoryItems(tx, { tenantId: params.tenantId, limit: page.limit, rawCursor: page.rawCursor });
    });
  });

  app.get(`${P}/items/:itemId`, async (request) => {
    const params = request.params as { tenantId: string; itemId: string };
    assertUuid(params.itemId, "itemId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      const item = await getInventoryItem(tx, params.tenantId, params.itemId);
      if (!item) throw notFound("Inventory item not found");
      return { item };
    });
  });

  app.patch(`${P}/items/:itemId`, async (request) => {
    const params = request.params as { tenantId: string; itemId: string };
    assertUuid(params.itemId, "itemId");
    const body = parseOrThrow(ItemPatch, request.body, "at least one item field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return { item: await updateInventoryItem(tx, { tenantId: params.tenantId, itemId: params.itemId, actorUserId: auth.user.id, ip, ...body }) };
    });
  });

  app.post(`${P}/items/:itemId/retire`, async (request) => {
    const params = request.params as { tenantId: string; itemId: string };
    assertUuid(params.itemId, "itemId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return {
        item: await retireInventoryItem(tx, {
          tenantId: params.tenantId,
          itemId: params.itemId,
          actorUserId: auth.user.id,
        }),
      };
    });
  });

  app.post(`${P}/items/:itemId/unretire`, async (request) => {
    const params = request.params as { tenantId: string; itemId: string };
    assertUuid(params.itemId, "itemId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return { item: await unretireInventoryItem(tx, { tenantId: params.tenantId, itemId: params.itemId, actorUserId: auth.user.id, ip }) };
    });
  });

  app.post(`${P}/issues`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(IssueBody, request.body, "item_id and a holder are required");
    const issue = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return issueInventoryItem(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        itemId: body.item_id,
        learnerId: body.learner_id,
        holderUserId: body.holder_user_id,
        quantity: body.quantity,
        dueOn: body.due_on,
        note: body.note,
      });
    });
    return reply.status(201).send({ issue });
  });

  app.get(`${P}/issues`, async (request) => {
    const params = request.params as { tenantId: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      return listOpenIssues(tx, params.tenantId, page.limit, page.rawCursor, issueStatusFilter(query.status));
    });
  });

  // The caller's own open issues (docs/TEACHER-READS.md, "My items"). Any active member of the school may read their own:
  // the rows are filtered to `holder_user_id = the caller`, so no inventory permission is needed or checked.
  app.get("/v1/tenants/:tenantId/me/inventory/issues", async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth }) =>
      listMyOpenIssues(tx, { tenantId: params.tenantId, userId: auth.user.id, page }),
    );
  });

  // Stock in and out (docs/INVENTORY-STOCK.md). Same permissions as the rest of the register.
  app.post(`${P}/movements`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(MovementBody, request.body, "item_id, kind and quantity are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return recordStockMovement(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        itemId: body.item_id,
        kind: body.kind,
        quantity: body.quantity,
        occurredOn: body.occurred_on,
        unitCostCents: body.unit_cost_cents,
        supplier: body.supplier,
        reference: body.reference,
        purpose: body.purpose,
        mealsServed: body.meals_served,
        note: body.note,
      });
    });
    return reply.status(201).send(out);
  });

  app.get(`${P}/movements`, async (request) => {
    const params = request.params as { tenantId: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    const page = pageFrom(request);
    const itemId = optionalUuid(query.item_id, "item_id");
    const from = optionalDate(query.from, "from");
    const to = optionalDate(query.to, "to");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      return listStockMovements(tx, { tenantId: params.tenantId, itemId, from, to, page });
    });
  });

  app.get(`${P}/stock-levels`, async (request) => {
    const params = request.params as { tenantId: string };
    const query = (request.query ?? {}) as Record<string, unknown>;
    const asOf = optionalDate(query.as_of, "as_of");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      return stockLevels(tx, { tenantId: params.tenantId, asOf });
    });
  });

  // The stock reports (docs/INVENTORY-STOCK.md, slice S1b): read-only, same permission as the register.
  const report = <T>(path: string, run: (args: { tenantId: string; query: Record<string, unknown> }) => (tx: Tx) => Promise<T>) =>
    app.get(`${P}/reports/${path}`, async (request) => {
      const params = request.params as { tenantId: string };
      const query = (request.query ?? {}) as Record<string, unknown>;
      return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
        await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
        // the query is validated after authorisation, as the other reports do: a refused caller learns nothing from a 400
        return run({ tenantId: params.tenantId, query })(tx);
      });
    });

  report("ledger", ({ tenantId, query }) => {
    const from = requiredDate(query.from, "from");
    const to = requiredDate(query.to, "to");
    return async (tx) => ({ from, to, entries: await stockLedger(tx, { tenantId, from, to }) });
  });
  report("usage", ({ tenantId, query }) => {
    const from = requiredDate(query.from, "from");
    const to = requiredDate(query.to, "to");
    const bucket = bucketFrom(query.bucket, "week");
    return async (tx) => ({ from, to, bucket, usage: await stockUsage(tx, { tenantId, from, to, bucket }) });
  });
  report("spend-by-month", ({ tenantId, query }) => {
    const from = requiredDate(query.from, "from");
    const to = requiredDate(query.to, "to");
    return async (tx) => ({ from, to, spend: await stockSpendByMonth(tx, { tenantId, from, to }) });
  });
  report("cost-per-meal", ({ tenantId, query }) => {
    const from = requiredDate(query.from, "from");
    const to = requiredDate(query.to, "to");
    const bucket = bucketFrom(query.bucket, "month");
    return async (tx) => ({ from, to, bucket, cost_per_meal: await stockCostPerMeal(tx, { tenantId, from, to, bucket }) });
  });
  report("headcount", ({ tenantId, query }) => {
    const from = requiredDate(query.from, "from");
    const to = requiredDate(query.to, "to");
    return async (tx) => ({ from, to, days: await stockHeadcount(tx, { tenantId, from, to }) });
  });
  report("flags", ({ tenantId, query }) => {
    const from = optionalDate(query.from, "from");
    const to = optionalDate(query.to, "to");
    return async (tx) => stockFlags(tx, { tenantId, from, to });
  });

  app.post(`${P}/issues/:issueId/close`, async (request) => {
    const params = request.params as { tenantId: string; issueId: string };
    assertUuid(params.issueId, "issueId");
    const body = parseOrThrow(CloseBody, request.body, "status is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.write", { ip, deferAudit: true });
      return {
        issue: await closeInventoryIssue(tx, {
          tenantId: params.tenantId,
          issueId: params.issueId,
          actorUserId: auth.user.id,
          status: body.status,
          returnedCondition: body.returned_condition,
          note: body.note,
        }),
      };
    });
  });

  // Port of Supabase `stock_insights` (kept OFF at launch via BLOOM_STOCK_INSIGHTS_ENABLED=false).
  app.post(`${P}/stock-insights`, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(StockInsightsBody, request.body, "from and to are required");

    const prep = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.inventory.read", { ip, deferAudit: true });
      if (!app.appConfig.bloomStockInsightsEnabled) {
        throw new AppError(503, "ai_feature_disabled", "Stock AI insights are not enabled yet.");
      }
      const range = stockInsightsRange(body.from, body.to);
      const settingsRes = await tx.query<{ ai_enabled?: boolean }>(
        `SELECT ai_enabled FROM finance_ai_helper_settings WHERE tenant_id = $1`,
        [params.tenantId],
      );
      const schoolAiEnabled = Boolean(settingsRes.rows[0]) && settingsRes.rows[0]?.ai_enabled !== false;
      if (!schoolAiEnabled && !auth.authz.isSuperAdmin) {
        throw new AppError(403, "forbidden", "Bloom AI is not enabled for this school.");
      }
      await assertSharedBloomRateLimit(tx, { userId: auth.user.id, tenantId: params.tenantId });
      const schoolRow = await tx.query<{ name: string }>(`SELECT name FROM tenants WHERE id = $1`, [params.tenantId]);
      const today = await schoolToday(tx, params.tenantId);
      const flagsRes = await stockFlags(tx, { tenantId: params.tenantId, from: range.from, to: range.to });
      const levelsRes = await stockLevels(tx, { tenantId: params.tenantId, asOf: today });
      const flags = stockFlagsForAi(flagsRes.flags);
      const levels = stockLevelsForAi(levelsRes.levels);
      return {
        range,
        today,
        schoolName: schoolRow.rows[0]?.name ?? "",
        flagsCount: flags.length,
        levelsCount: levels.length,
        prompt: stockInsightsPrompt({ schoolName: schoolRow.rows[0]?.name ?? "", today, range, flags, levels }),
        userId: auth.user.id,
        role: auth.authz.role,
        isSuperAdmin: auth.authz.isSuperAdmin,
        ip,
      };
    });

    const out = await getBloomAiProvider(app.appConfig).generate({
      tenantId: params.tenantId,
      actorUserId: prep.userId,
      actorRole: prep.role,
      isSuperAdmin: prep.isSuperAdmin,
      requestedScope: "school",
      allowedScopes: ["public", "school"],
      prompt: prep.prompt,
    });

    if (out.status === "not_configured") {
      throw new AppError(503, "ai_provider_not_configured", "Bloom AI provider is not configured.");
    }
    if (out.status === "unavailable") {
      throw new AppError(503, "ai_provider_unavailable", "Bloom AI is temporarily unavailable.");
    }

    let parsedInsights: unknown;
    try {
      parsedInsights = JSON.parse(out.answer);
    } catch {
      throw new AppError(502, "ai_bad_response", "Bloom AI returned an invalid stock insights payload.");
    }
    const insights = StockInsightsResponseSchema.safeParse(parsedInsights);
    if (!insights.success) {
      throw new AppError(502, "ai_bad_response", "Bloom AI returned an invalid stock insights payload.");
    }

    await withSystemTenantTransaction(pool, { tenantId: params.tenantId, userId: prep.userId }, (tx) =>
      recordSecurityEvent(tx, {
        eventType: "ai.stock_insights.requested",
        actorUserId: prep.userId,
        tenantId: params.tenantId,
        detail: { from: prep.range.from, to: prep.range.to, flagsCount: prep.flagsCount, levelsCount: prep.levelsCount },
        ip: prep.ip,
      }),
    );

    return { from: prep.range.from, to: prep.range.to, insights: insights.data };
  });
}
