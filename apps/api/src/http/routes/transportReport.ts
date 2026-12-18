import type { FastifyInstance } from "fastify";
import type { AppPool } from "../../db/pool.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { transportReport } from "../../modules/finance/transportReport.js";
import { validationError } from "../errors.js";
import { inTenant, optionalUuid } from "../routeKit.js";

/**
 * The transport report (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2): per route and fare band, riders, what a term billed for transport
 * and the status of those learners' invoices, plus the riders with no price. Next to the other finance reports; `resource.finance.read`.
 */
export async function registerTransportReportRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/tenants/:tenantId/finance/reports/transport", async (request) => {
    const params = request.params as { tenantId: string };
    const termId = optionalUuid((request.query as Record<string, unknown>).term_id, "term_id");
    if (!termId) throw validationError("term_id is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.finance.read", { ip, deferAudit: true });
      return { transport_report: await transportReport(tx, { tenantId: params.tenantId, termId }) };
    });
  });
}
