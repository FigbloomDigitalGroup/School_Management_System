import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { applyGuardianCsvImport, previewGuardianCsvImport } from "../../modules/imports/guardiansCsv.js";
import { applyLearnerUpdatesCsvImport, permissionsForGroups, previewLearnerUpdatesCsvImport } from "../../modules/imports/learnerUpdatesCsv.js";
import { applyLearnerCsvImport, previewLearnerCsvImport } from "../../modules/imports/learnersCsv.js";
import { inTenant } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

const PreviewBody = z.strictObject({
  csv: z.string().min(1).max(1_000_000),
});

const ApplyBody = z.strictObject({
  import_id: z.guid(),
});

/**
 * OA-2: Route-level Fastify bodyLimit for the 1,000,000-character CSV preview payload
 * wrapped in a JSON `{ "csv": "..." }` envelope (1.5 MiB), while the global app bodyLimit
 * remains 64 KiB for all other endpoints.
 */
export const IMPORT_PREVIEW_BODY_LIMIT = 1_572_864;

const P = "/v1/tenants/:tenantId/imports/learners";
const PG = "/v1/tenants/:tenantId/imports/guardians";
const PU = "/v1/tenants/:tenantId/imports/learner-updates";

export async function registerImportRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post(`${P}/preview`, { bodyLimit: IMPORT_PREVIEW_BODY_LIMIT }, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(PreviewBody, request.body, "csv is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.import.write", { ip, deferAudit: true });
      return {
        preview: await previewLearnerCsvImport(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          csv: body.csv,
          ip,
        }),
      };
    });
  });

  app.post(`${P}/apply`, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(ApplyBody, request.body, "import_id is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.import.write", { ip, deferAudit: true });
      return {
        result: await applyLearnerCsvImport(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          importId: body.import_id,
          ip,
        }),
      };
    });
  });

  // Guardian CSV import (migration 188). A guardian file creates guardians and links them to learners, and it reads the guardians
  // already on file to avoid making a person twice, so on top of the import right it needs what those routes need.
  const requireGuardianImportRights = async (
    tx: Parameters<typeof requirePermission>[0],
    authz: Parameters<typeof requirePermission>[1],
    ip: string | null,
  ): Promise<void> => {
    for (const code of ["resource.import.write", "resource.guardian.write", "resource.guardian.read", "resource.learner.read"] as const) {
      await requirePermission(tx, authz, code, { ip, deferAudit: true });
    }
  };

  app.post(`${PG}/preview`, { bodyLimit: IMPORT_PREVIEW_BODY_LIMIT }, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(PreviewBody, request.body, "csv is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requireGuardianImportRights(tx, auth.authz, ip);
      return {
        preview: await previewGuardianCsvImport(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          csv: body.csv,
          ip,
        }),
      };
    });
  });

  app.post(`${PG}/apply`, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(ApplyBody, request.body, "import_id is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requireGuardianImportRights(tx, auth.authz, ip);
      return {
        result: await applyGuardianCsvImport(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          importId: body.import_id,
          ip,
        }),
      };
    });
  });

  // Learner updates CSV import (migration 195). A file of changes to learners already in the school. The import right and the right to read learners
  // come first, before anything of the file is read; then each group of columns the file has needs what its own screen needs, checked as soon as the
  // header is known (on the apply, from the groups the batch remembers).
  const requireLearnerUpdatesBaseRights = async (
    tx: Parameters<typeof requirePermission>[0],
    authz: Parameters<typeof requirePermission>[1],
    ip: string | null,
  ): Promise<void> => {
    for (const code of ["resource.import.write", "resource.learner.read"] as const) {
      await requirePermission(tx, authz, code, { ip, deferAudit: true });
    }
  };
  const groupRightsCheck =
    (tx: Parameters<typeof requirePermission>[0], authz: Parameters<typeof requirePermission>[1], ip: string | null) =>
    async (groups: Parameters<typeof permissionsForGroups>[0]): Promise<void> => {
      for (const code of permissionsForGroups(groups)) await requirePermission(tx, authz, code, { ip, deferAudit: true });
    };

  app.post(`${PU}/preview`, { bodyLimit: IMPORT_PREVIEW_BODY_LIMIT }, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requireLearnerUpdatesBaseRights(tx, auth.authz, ip);
      const body = parseOrThrow(PreviewBody, request.body, "csv is required");
      return {
        preview: await previewLearnerUpdatesCsvImport(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          csv: body.csv,
          ip,
          requireGroupRights: groupRightsCheck(tx, auth.authz, ip),
        }),
      };
    });
  });

  app.post(`${PU}/apply`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requireLearnerUpdatesBaseRights(tx, auth.authz, ip);
      const body = parseOrThrow(ApplyBody, request.body, "import_id is required");
      return {
        result: await applyLearnerUpdatesCsvImport(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          importId: body.import_id,
          ip,
          requireGroupRights: groupRightsCheck(tx, auth.authz, ip),
        }),
      };
    });
  });
}
