import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { disconnectConnection, getConnection, recordTestOutcome, saveConnection } from "../../modules/finance/mpesaCredentials.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { AppError, conflict } from "../errors.js";
import { inTenant } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

/**
 * A school's own M-Pesa connection (migration 176, docs/MPESA-SCHOOL-CONNECTION.md): its paybill and the three secrets of its own
 * Daraja app, kept encrypted. Every route needs `resource.finance.administer` (the school's finance administrator); saving and
 * disconnecting also need a recent sign-in (the same step-up as the other sensitive finance actions). The secrets are accepted here and
 * are never returned, logged or put in an error: every response says only whether the school is connected and tested.
 *
 * Exported: the route is under /finance, so its body is part of the Stage 11 finance contract (FINANCE_REQUEST_SCHEMAS).
 */
const Secret = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[\x21-\x7E]+$/); // printable ASCII with no spaces: a pasted newline or trailing space is refused, never stored
export const MpesaConnectionBody = z.strictObject({
  shortcode: z.string().regex(/^[0-9]{5,7}$/),
  environment: z.enum(["sandbox", "production"]),
  consumer_key: Secret(8, 256),
  consumer_secret: Secret(8, 256),
  passkey: Secret(8, 512),
});

const ADMIN = "resource.finance.administer" as const;
const P = "/v1/tenants/:tenantId/finance/mpesa/connection";

export async function registerMpesaConnectionRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get(P, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, ADMIN, { ip, deferAudit: true });
      return { connection: await getConnection(tx, params.tenantId, app.appConfig) };
    });
  });

  app.put(P, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(MpesaConnectionBody, request.body, "shortcode, environment, consumer_key, consumer_secret and passkey are required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, ADMIN, { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);
      return { connection: await saveConnection(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ip, config: app.appConfig, connection: body }) };
    });
  });

  // "Test connection": asks Safaricom for an access token with the stored key and secret, and nothing else. No money moves.
  // Safaricom is called BETWEEN two short transactions, never inside one; the permission is checked again after the call.
  app.post(`${P}/test`, async (request) => {
    const params = request.params as { tenantId: string };
    const started = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, ADMIN, { ip, deferAudit: true });
      if (!app.mpesaProviders.available()) throw new AppError(503, "not_configured", "Connecting M-Pesa is not available right now");
      const tester = await app.mpesaProviders.forConnectionTest(tx, params.tenantId);
      if (!tester) throw conflict("This school has not connected M-Pesa yet");
      return { tester, userId: auth.user.id, ip };
    });
    const outcome = await started.tester.check();
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, ADMIN, { ip, deferAudit: true });
      const connection = await recordTestOutcome(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        ip,
        version: started.tester.version,
        outcome,
        config: app.appConfig,
      });
      return { outcome, connection };
    });
  });

  // Disconnect: the secrets are wiped. Refused while a payment prompt is still in progress (its status could no longer be asked of Safaricom).
  app.delete(P, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, ADMIN, { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);
      return { connection: await disconnectConnection(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ip, config: app.appConfig }) };
    });
  });
}
