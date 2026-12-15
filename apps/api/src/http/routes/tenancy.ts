import type { FastifyInstance } from "fastify";
import type { AppPool } from "../../db/pool.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { assertSameTenant, getTenant } from "../../modules/tenancy/context.js";
import { clientIp } from "../clientIp.js";
import { AppError, notFound } from "../errors.js";
import { withTenantRequest } from "../tenantRequest.js";

export async function registerTenancyRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/tenants/:tenantId", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, tenantId);
      await requirePermission(tx, auth.authz, "tenant.read", {
        ip: clientIp(request),
        deferAudit: true,
      });
      try {
        const tenant = await getTenant(tx, tenantId);
        // The kind of school ("k12" or "higher_ed") is not private: it decides which menu a member sees. Every member who may read the
        // school may read it here, though only an administrator may read the whole school profile (`GET .../school-profile`).
        // How the school asks to be paid (paybill, till, bank details, notes) is read here too, for the same reason: a parent, a learner and the bursar must
        // be able to see where to pay (docs/SCHOOL-PAYMENT-DETAILS.md). It is the school's public instruction, not a secret, so it follows `tenant.read`.
        const profile = await tx.query<{
          institution_type: string | null;
          payment_paybill: string | null;
          payment_paybill_account: string | null;
          payment_till: string | null;
          payment_bank_details: string | null;
          payment_notes: string | null;
        }>(
          `SELECT institution_type, payment_paybill, payment_paybill_account, payment_till, payment_bank_details, payment_notes
             FROM school_profiles WHERE tenant_id = $1`,
          [tenantId],
        );
        return {
          id: tenant.id,
          name: tenant.name,
          slug: tenant.slug,
          status: tenant.status,
          timezone: tenant.timezone,
          organizationId: tenant.organization_id,
          institutionType: profile.rows[0]?.institution_type ?? null,
          paymentPaybill: profile.rows[0]?.payment_paybill ?? null,
          paymentPaybillAccount: profile.rows[0]?.payment_paybill_account ?? null,
          paymentTill: profile.rows[0]?.payment_till ?? null,
          paymentBankDetails: profile.rows[0]?.payment_bank_details ?? null,
          paymentNotes: profile.rows[0]?.payment_notes ?? null,
          // Can a parent or a learner be sent an M-Pesa prompt for this school? True only once the school has connected its own paybill and
          // tested it (migration 176). A plain yes or no: nothing about the connection itself is shown to every member.
          mpesaPromptAvailable: await app.mpesaProviders.promptAvailable(tx, tenantId),
        };
      } catch (err) {
        // Only a genuine not-found/forbidden is a 404. A database failure (timeout, outage,
        // permission) must surface as 503/500, not masquerade as a missing school.
        if (err instanceof AppError && (err.statusCode === 404 || err.statusCode === 403)) {
          throw notFound("Tenant not found");
        }
        throw err;
      }
    });
  });
}
