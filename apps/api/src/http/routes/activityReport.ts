import type { FastifyInstance } from "fastify";
import type { AppPool } from "../../db/pool.js";
import { activityReport } from "../../modules/finance/activityReport.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { validationError } from "../errors.js";
import { inTenant, optionalUuid } from "../routeKit.js";

/**
 * GET /finance/reports/activities?term_id= (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 3): per activity, who is in it, its price, what the
 * term billed for it and the members who were not billed. Read only, `resource.finance.read` like the other finance reports.
 */
export async function registerActivityReportRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/tenants/:tenantId/finance/reports/activities", async (request) => {
    const params = request.params as { tenantId: string };
    const termId = optionalUuid((request.query as Record<string, unknown>).term_id, "term_id");
    if (!termId) throw validationError("term_id is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.finance.read", { ip, deferAudit: true });
      return { activity_report: await activityReport(tx, { tenantId: params.tenantId, termId }) };
    });
  });
}
