import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { markStorageObjectDeleted } from "../../modules/storage/service.js";
import { notFound, validationError } from "../errors.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { uuidString } from "../schemas.js";
import { parseOrThrow } from "../validation.js";

const OWNER_TYPES = [
  "announcement",
  "homework",
  "homework_hand_in",
  "learning_material",
  "exam_paper",
  "chat_message",
  "payment_proof",
  "document",
] as const;

const CreateAttachmentBody = z.strictObject({
  owner_type: z.enum(OWNER_TYPES),
  owner_id: uuidString,
  storage_object_id: uuidString.nullable().optional(),
  kind: z.enum(["document", "video", "image", "audio", "link"]).optional(),
  title: z.string().trim().min(1).max(255),
  url: z.string().trim().max(2000).nullable().optional(),
  original_filename: z.string().max(255).nullable().optional(),
  content_type: z.string().max(128).nullable().optional(),
  byte_size: z.number().int().min(0).nullable().optional(),
});

/**
 * File attachments and object-link routes across modules (F2-F5, migration 161).
 * Tenant isolation is enforced by forced RLS + explicit storage_objects tenant check.
 */
export async function registerAttachmentRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/tenants/:tenantId/attachments", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const q = request.query as { ownerType?: string; ownerIds?: string };

    return inTenant(app, pool, request, tenantId, async ({ tx }) => {
      // Validated after the caller is authenticated and a member of this school, so an anonymous or cross-school caller
      // gets the 401/403 and never a 400 or an empty list.
      if (!q.ownerType || !(OWNER_TYPES as readonly string[]).includes(q.ownerType)) {
        throw validationError("ownerType is required");
      }
      const ids = (q.ownerIds ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length === 0) return { attachments: [] };
      if (ids.length > 200) throw validationError("At most 200 ownerIds per request");
      for (const id of ids) assertUuid(id, "ownerIds");

      const r = await tx.query(
        `SELECT id, owner_type, owner_id, storage_object_id, kind, title, url,
                original_filename, content_type, byte_size::bigint AS byte_size, created_at
           FROM file_attachments
          WHERE tenant_id = $1 AND owner_type = $2 AND owner_id = ANY($3::uuid[]) AND archived_at IS NULL
          ORDER BY created_at ASC`,
        [tenantId, q.ownerType, ids],
      );
      return {
        attachments: r.rows.map((row) => ({
          ...row,
          byte_size: row.byte_size != null ? Number(row.byte_size) : null,
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/attachments", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(CreateAttachmentBody, request.body, "Invalid attachment payload");
    const out = await inTenant(app, pool, request, tenantId, async ({ tx, auth }) => {
      // After authentication, like the rest of the route: a caller who is not signed in answers 401, not 400.
      if (!body.storage_object_id && !body.url) {
        throw validationError("Either storage_object_id or url is required");
      }
      if (body.storage_object_id) {
        // A receipt stays with its expense: removing an attachment also removes its file (below), and only the expense decides about that one.
        const obj = await tx.query(
          `SELECT 1 FROM storage_objects WHERE tenant_id = $1 AND id = $2 AND status <> 'deleted' AND owner_resource_type <> 'expense_receipt'`,
          [tenantId, body.storage_object_id],
        );
        if (obj.rowCount !== 1) throw validationError("storage_object_id not found in this school");
      }
      const r = await tx.query(
        `INSERT INTO file_attachments (
           tenant_id, owner_type, owner_id, storage_object_id, kind, title, url,
           original_filename, content_type, byte_size, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id, owner_type, owner_id, storage_object_id, kind, title, url,
                   original_filename, content_type, byte_size, created_at`,
        [
          tenantId,
          body.owner_type,
          body.owner_id,
          body.storage_object_id ?? null,
          body.kind ?? (body.url ? "link" : "document"),
          body.title,
          body.url ?? null,
          body.original_filename ?? null,
          body.content_type ?? null,
          body.byte_size ?? null,
          auth.user.id,
        ],
      );
      const row = r.rows[0]!;
      return {
        attachment: {
          ...row,
          byte_size: row.byte_size != null ? Number(row.byte_size) : null,
        },
      };
    });
    return reply.status(201).send(out);
  });

  app.delete("/v1/tenants/:tenantId/attachments/:attachmentId", async (request) => {
    const { tenantId, attachmentId } = request.params as { tenantId: string; attachmentId: string };
    assertUuid(attachmentId, "attachmentId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      const r = await tx.query<{ id: string; storage_object_id: string | null; created_by: string | null }>(
        `UPDATE file_attachments
            SET archived_at = now()
          WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL
          RETURNING id, storage_object_id, created_by`,
        [tenantId, attachmentId],
      );
      const row = r.rows[0];
      if (!row) throw notFound("Attachment not found");
      if (row.storage_object_id) {
        await markStorageObjectDeleted(tx, {
          tenantId,
          objectId: row.storage_object_id,
          actorUserId: auth.user.id,
          ip,
        }).catch(() => {});
      }
      return { ok: true };
    });
  });

  // F4: School crest logo link & staff avatar link
  const ObjectIdBody = z.strictObject({ object_id: uuidString.nullable() });

  app.patch("/v1/tenants/:tenantId/school-profile/logo", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(ObjectIdBody, request.body, "object_id is required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.school_profile.write", { ip, deferAudit: true });
      if (body.object_id) {
        const obj = await tx.query(`SELECT 1 FROM storage_objects WHERE tenant_id = $1 AND id = $2 AND status <> 'deleted'`, [tenantId, body.object_id]);
        if (obj.rowCount !== 1) throw validationError("Logo storage object not found in this school");
      }
      await tx.query(
        `UPDATE school_profiles SET logo_object_id = $2, updated_at = now() WHERE tenant_id = $1`,
        [tenantId, body.object_id],
      );
      return { ok: true, logo_object_id: body.object_id };
    });
  });

  app.patch("/v1/tenants/:tenantId/staff/:staffId/avatar", async (request) => {
    const { tenantId, staffId } = request.params as { tenantId: string; staffId: string };
    assertUuid(staffId, "staffId");
    const body = parseOrThrow(ObjectIdBody, request.body, "object_id is required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.staff.write", { ip, deferAudit: true });
      if (body.object_id) {
        const obj = await tx.query(`SELECT 1 FROM storage_objects WHERE tenant_id = $1 AND id = $2 AND status <> 'deleted'`, [tenantId, body.object_id]);
        if (obj.rowCount !== 1) throw validationError("Avatar storage object not found in this school");
      }
      const r = await tx.query(
        `UPDATE staff_members SET avatar_object_id = $3, updated_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, staffId, body.object_id],
      );
      if (!r.rows[0]) throw notFound("Staff member not found");
      return { ok: true, avatar_object_id: body.object_id };
    });
  });
}
