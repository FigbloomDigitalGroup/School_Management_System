import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import {
  archiveSchoolDayOff,
  assertHolidayDate,
  createSchoolDayOff,
  DAY_OFF_KINDS,
  listPlatformPublicHolidays,
  listSchoolHolidays,
} from "../../modules/academics/holidays.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { notFound, validationError } from "../errors.js";
import { asPlatformActor, requirePlatformActor } from "../platformAccess.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { calendarDateString } from "../schemas.js";
import { parseOrThrow } from "../validation.js";

const DayOffBody = z.strictObject({
  starts_on: calendarDateString,
  ends_on: calendarDateString,
  name: z.string().min(1).max(120).regex(/\S/),
  kind: z.enum(DAY_OFF_KINDS).optional(), // absent means "school_holiday" (applied in the route, so the documented schema stays optional)
});

const PublicHolidayBody = z.strictObject({
  country_code: z.string().regex(/^[A-Z]{2}$/).optional(), // absent means "KE" (applied in the route)
  holiday_date: calendarDateString,
  name: z.string().min(1).max(120).regex(/\S/),
});

export const HOLIDAY_REQUEST_SCHEMAS = {
  "POST /v1/tenants/{tenantId}/holidays/days-off": DayOffBody,
  "POST /v1/platform/public-holidays": PublicHolidayBody,
} as const;

export async function registerHolidayRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/tenants/:tenantId/holidays", async (request) => {
    const params = request.params as { tenantId: string };
    const q = (request.query ?? {}) as Record<string, unknown>;
    const from = typeof q.from === "string" && q.from.trim() ? assertHolidayDate(q.from.trim(), "from") : undefined;
    const to = typeof q.to === "string" && q.to.trim() ? assertHolidayDate(q.to.trim(), "to") : undefined;
    return inTenant(app, pool, request, params.tenantId, async ({ tx }) =>
      listSchoolHolidays(tx, { tenantId: params.tenantId, from, to }),
    );
  });

  app.post("/v1/tenants/:tenantId/holidays/days-off", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(DayOffBody, request.body, "starts_on, ends_on and name are required");
    const dayOff = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return createSchoolDayOff(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        starts_on: body.starts_on,
        ends_on: body.ends_on,
        name: body.name,
        kind: body.kind ?? "school_holiday",
        ip,
      });
    });
    return reply.status(201).send({ day_off: dayOff });
  });

  app.post("/v1/tenants/:tenantId/holidays/days-off/:dayOffId/archive", async (request) => {
    const params = request.params as { tenantId: string; dayOffId: string };
    assertUuid(params.dayOffId, "dayOffId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return {
        day_off: await archiveSchoolDayOff(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          dayOffId: params.dayOffId,
          ip,
        }),
      };
    });
  });

  app.get("/v1/platform/public-holidays", async (request) => {
    const actor = await requirePlatformActor(app, pool, request, "platform.tenants.read");
    const q = (request.query ?? {}) as Record<string, unknown>;
    const countryCode = typeof q.country_code === "string" ? q.country_code : "KE";
    let year: number | undefined;
    if (q.year !== undefined && q.year !== "") {
      const n = Number(q.year);
      if (!Number.isInteger(n) || n < 2000 || n > 2100) throw validationError("year must be between 2000 and 2100");
      year = n;
    }
    return asPlatformActor(
      app,
      pool,
      actor,
      async (db) => ({ public_holidays: await listPlatformPublicHolidays(db, { countryCode, year }) }),
      { sensitive: false },
    );
  });

  app.post("/v1/platform/public-holidays", async (request, reply) => {
    const actor = await requirePlatformActor(app, pool, request, "platform.holidays.manage");
    const body = parseOrThrow(PublicHolidayBody, request.body, "holiday_date and name are required");
    const holiday = await asPlatformActor(
      app,
      pool,
      actor,
      async (db) => {
        const res = await db.query<{ id: string }>(
          `SELECT public.platform_upsert_public_holiday($1, $2::date, $3) AS id`,
          [body.country_code ?? "KE", body.holiday_date, body.name],
        );
        const id = res.rows[0]!.id;
        const row = (
          await db.query<{ id: string; country_code: string; holiday_date: string; name: string; created_at: Date }>(
            `SELECT id, country_code, holiday_date::text AS holiday_date, name, created_at
               FROM public_holidays WHERE id = $1`,
            [id],
          )
        ).rows[0]!;
        return { ...row, created_at: row.created_at.toISOString() };
      },
      { sensitive: true },
    );
    return reply.status(201).send({ public_holiday: holiday });
  });

  app.delete("/v1/platform/public-holidays/:holidayId", async (request) => {
    const actor = await requirePlatformActor(app, pool, request, "platform.holidays.manage");
    const params = request.params as { holidayId: string };
    assertUuid(params.holidayId, "holidayId");
    const deleted = await asPlatformActor(
      app,
      pool,
      actor,
      async (db) => {
        const res = await db.query<{ deleted: boolean }>(
          `SELECT public.platform_delete_public_holiday($1::uuid) AS deleted`,
          [params.holidayId],
        );
        return Boolean(res.rows[0]?.deleted);
      },
      { sensitive: true },
    );
    if (!deleted) throw notFound("Public holiday not found");
    return { deleted: true, id: params.holidayId };
  });
}
