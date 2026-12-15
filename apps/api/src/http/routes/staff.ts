import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidString } from "../schemas.js";
import type { AppPool } from "../../db/pool.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import {
  archiveStaffMember,
  createStaffMember,
  getOwnStaffMember,
  getStaffMemberById,
  listStaffMembersPage,
  restoreStaffMember,
  updateStaffMember,
} from "../../modules/directory/staffMembers.js";
import {
  CONTACT_EMAIL_MAX_LENGTH,
  CONTACT_EMAIL_PATTERN,
  CONTACT_PHONE_PATTERN,
} from "../../modules/directory/contact.js";
import { parseSearchTerm } from "../../modules/directory/search.js";
import { assertSameTenant } from "../../modules/tenancy/context.js";
import { clientIp } from "../clientIp.js";
import { AppError, forbidden, notFound, validationError } from "../errors.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { withTenantRequest } from "../tenantRequest.js";
import { parseOrThrow } from "../validation.js";
import { pageFromKeysetRows, parseListQuery } from "../pagination.js";

const UuidParam = uuidString;
const Classification = z.enum(["school_admin", "teacher", "driver", "staff"]);

// P3-AUDIT-013: the same shapes the guardian directory publishes and enforces, so a staff phone
// number and a guardian phone number mean the same thing. Previously length-only.
const StaffPhone = z.string().regex(new RegExp(CONTACT_PHONE_PATTERN));
const StaffEmail = z
  .string()
  .max(CONTACT_EMAIL_MAX_LENGTH)
  .regex(new RegExp(CONTACT_EMAIL_PATTERN));

const CreateSchema = z.strictObject({
  full_name: z.string().min(1).max(120),
  staff_title: z.string().min(1).max(120).nullable().optional(),
  classification: Classification.optional(),
  phone: StaffPhone.nullable().optional(),
  email: StaffEmail.nullable().optional(),
  userId: uuidString.nullable().optional(),
});

const PatchSchema = z
  .strictObject({
    full_name: z.string().min(1).max(120).optional(),
    staff_title: z.string().min(1).max(120).nullable().optional(),
    classification: Classification.optional(),
    phone: StaffPhone.nullable().optional(),
    email: StaffEmail.nullable().optional(),
    userId: uuidString.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

function rejectClientSuppliedPermissions(body: unknown): void {
  if (body && typeof body === "object" && "permissions" in body) {
    throw forbidden("Client-supplied permissions are not accepted");
  }
}

export async function registerStaffRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post("/v1/tenants/:tenantId/staff", async (request, reply) => {
    const params = request.params as { tenantId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    rejectClientSuppliedPermissions(request.body);
    const parsed = parseOrThrow(CreateSchema, request.body, "full_name is required");
    const key = parseIdempotencyKey(request.headers["idempotency-key"]);
    const out = await withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.write", {
        ip: clientIp(request),
        deferAudit: true,
      });
      return runIdempotent(tx, {
        key,
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/staff",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const staff = await createStaffMember(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            ...parsed,
            ip: clientIp(request),
          });
          return { value: { staff }, resourceType: "staff", resourceId: staff.id };
        },
        replay: async (_type, id) => {
          try {
            return { staff: await getStaffMemberById(tx, { tenantId: params.tenantId, staffId: id }) };
          } catch (err) {
            if (err instanceof AppError && err.statusCode === 404) return null;
            throw err;
          }
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/staff", async (request) => {
    const params = request.params as { tenantId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    const query = request.query as Record<string, unknown>;
    let active: boolean | null = null;
    if (query.active === "true") active = true;
    else if (query.active === "false") active = false;
    else if (query.active !== undefined && query.active !== null && query.active !== "") {
      throw validationError("active must be true or false");
    }
    const q = parseSearchTerm(query.q);
    const list = parseListQuery(query, {
      sort: "name",
      filter: { resource: "staff", tenantId: params.tenantId, active, q },
      keySpecs: [{ kind: "text", maxLen: 120 }, { kind: "uuid" }],
    });
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.read", {
        ip: clientIp(request),
        deferAudit: true,
      });
      const rows = await listStaffMembersPage(tx, {
        tenantId: params.tenantId,
        limit: list.limit,
        cursorKeys: list.cursor?.k ?? null,
        active,
        q,
      });
      const page = pageFromKeysetRows(rows, {
        limit: list.limit,
        sort: list.sort,
        fingerprint: list.fingerprint,
        keysOf: (row) => [row._sort_name, row.id],
      });
      return {
        staff: page.items.map(({ _sort_name: _, ...member }) => member),
        page: page.page,
      };
    });
  });

  // The caller's own staff record. Any member of the school may read their OWN row (no directory permission): the teaching
  // records (class teacher, teaching assignments, timetable) name staff ids, and a teacher who cannot read the staff list could
  // otherwise never tell which of them is theirs. Declared before ":staffId": the literal segment wins either way.
  app.get("/v1/tenants/:tenantId/staff/me", async (request) => {
    const params = request.params as { tenantId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      const staff = await getOwnStaffMember(tx, { tenantId: params.tenantId, userId: auth.user.id });
      if (!staff) throw notFound("No staff record is linked to this account in this school");
      return { staff };
    });
  });

  app.get("/v1/tenants/:tenantId/staff/:staffId", async (request) => {
    const params = request.params as { tenantId: string; staffId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    if (!UuidParam.safeParse(params.staffId).success) throw validationError("staffId must be a UUID");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.read", {
        ip: clientIp(request),
        deferAudit: true,
      });
      return { staff: await getStaffMemberById(tx, { tenantId: params.tenantId, staffId: params.staffId }) };
    });
  });

  app.patch("/v1/tenants/:tenantId/staff/:staffId", async (request) => {
    const params = request.params as { tenantId: string; staffId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    if (!UuidParam.safeParse(params.staffId).success) throw validationError("staffId must be a UUID");
    rejectClientSuppliedPermissions(request.body);
    const parsed = parseOrThrow(PatchSchema, request.body, "At least one staff field is required");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.write", {
        ip: clientIp(request),
        deferAudit: true,
      });
      return {
        staff: await updateStaffMember(tx, {
          tenantId: params.tenantId,
          staffId: params.staffId,
          actorUserId: auth.user.id,
          ...parsed,
          ip: clientIp(request),
        }),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/staff/:staffId/archive", async (request) => {
    const params = request.params as { tenantId: string; staffId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    if (!UuidParam.safeParse(params.staffId).success) throw validationError("staffId must be a UUID");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.write", {
        ip: clientIp(request),
        deferAudit: true,
      });
      return {
        staff: await archiveStaffMember(tx, {
          tenantId: params.tenantId,
          staffId: params.staffId,
          actorUserId: auth.user.id,
          ip: clientIp(request),
        }),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/staff/:staffId/restore", async (request) => {
    const params = request.params as { tenantId: string; staffId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    if (!UuidParam.safeParse(params.staffId).success) throw validationError("staffId must be a UUID");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.write", {
        ip: clientIp(request),
        deferAudit: true,
      });
      return {
        staff: await restoreStaffMember(tx, {
          tenantId: params.tenantId,
          staffId: params.staffId,
          actorUserId: auth.user.id,
          ip: clientIp(request),
        }),
      };
    });
  });

  // W2.8: Subjects a teacher can teach
  app.get("/v1/tenants/:tenantId/staff-subjects", async (request) => {
    const params = request.params as { tenantId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.read", { ip: clientIp(request), deferAudit: true });
      const r = await tx.query<{ staff_id: string; subject_id: string }>(
        `SELECT staff_id, subject_id FROM staff_subjects WHERE tenant_id = $1 AND archived_at IS NULL ORDER BY staff_id, subject_id`,
        [params.tenantId],
      );
      return { items: r.rows };
    });
  });

  app.get("/v1/tenants/:tenantId/staff/:staffId/subjects", async (request) => {
    const params = request.params as { tenantId: string; staffId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    if (!UuidParam.safeParse(params.staffId).success) throw validationError("staffId must be a UUID");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.read", { ip: clientIp(request), deferAudit: true });
      const r = await tx.query<{ subject_id: string }>(
        `SELECT subject_id FROM staff_subjects WHERE tenant_id = $1 AND staff_id = $2 AND archived_at IS NULL ORDER BY subject_id`,
        [params.tenantId, params.staffId],
      );
      return { subject_ids: r.rows.map((x) => x.subject_id) };
    });
  });

  const SetStaffSubjectsSchema = z.strictObject({
    subject_ids: z.array(UuidParam).max(100),
  });

  app.put("/v1/tenants/:tenantId/staff/:staffId/subjects", async (request) => {
    const params = request.params as { tenantId: string; staffId: string };
    if (!UuidParam.safeParse(params.tenantId).success) throw validationError("tenantId must be a UUID");
    if (!UuidParam.safeParse(params.staffId).success) throw validationError("staffId must be a UUID");
    const parsed = parseOrThrow(SetStaffSubjectsSchema, request.body, "subject_ids must be an array of UUIDs");
    return withTenantRequest(pool, app.appConfig, request, async ({ tx, auth }) => {
      assertSameTenant(auth.authz.tenantId, params.tenantId);
      await requirePermission(tx, auth.authz, "resource.staff.write", { ip: clientIp(request), deferAudit: true });
      await getStaffMemberById(tx, { tenantId: params.tenantId, staffId: params.staffId });
      const uniqueIds = [...new Set(parsed.subject_ids)];
      if (uniqueIds.length > 0) {
        const valid = await tx.query<{ id: string }>(
          `SELECT id FROM subjects WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [params.tenantId, uniqueIds],
        );
        if (valid.rows.length !== uniqueIds.length) {
          throw validationError("One or more subject_ids do not belong to this school");
        }
      }
      // The runtime role has no DELETE on this table (migration 165): subjects left out of the new set are archived, and a
      // subject added back clears its archive stamp.
      await tx.query(
        `UPDATE staff_subjects SET archived_at = now()
          WHERE tenant_id = $1 AND staff_id = $2 AND archived_at IS NULL AND NOT (subject_id = ANY($3::uuid[]))`,
        [params.tenantId, params.staffId, uniqueIds],
      );
      for (const subjectId of uniqueIds) {
        await tx.query(
          `INSERT INTO staff_subjects (tenant_id, staff_id, subject_id) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, staff_id, subject_id) DO UPDATE SET archived_at = NULL`,
          [params.tenantId, params.staffId, subjectId],
        );
      }
      return { subject_ids: uniqueIds };
    });
  });
}
