import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppPool } from "../../db/pool.js";
import { withIdentityAccess } from "../../db/identityAccess.js";
import { logError } from "../../log.js";

/**
 * Server-to-server Figbloom Console Schools switch (`POST /v1/internal/platform-schools`), replacing
 * `supabase/functions/platform-schools/index.ts`.
 *
 * Called server-to-server by `console.figbloom.org` (bloomHR's `/api`). Authenticated in constant time
 * via header `x-platform-secret` against `PLATFORM_CONSOLE_SECRET` (>= 32 chars).
 */
export const MIN_SECRET_LENGTH = 32;
export const MAX_REASON_LENGTH = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SETTABLE_STATUSES = new Set(["active", "suspended"]);

export function constantTimeSecretMatch(presented: string | undefined, expected: string | undefined): boolean {
  if (!expected || expected.length < MIN_SECRET_LENGTH) return false;
  if (!presented || presented.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"));
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return typeof v === "string" ? v.trim() : undefined;
}

export async function registerPlatformConsoleSchoolsRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post("/v1/internal/platform-schools", async (request, reply) => {
    const secret = app.appConfig.platformConsoleSecret;
    const given = headerValue(request, "x-platform-secret");
    if (!constantTimeSecretMatch(given, secret)) {
      return reply.status(401).send({ error: { code: "unauthorized", message: "The platform secret is missing or wrong." } });
    }

    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.status(400).send({ error: { code: "invalid_body", message: "The request body must be a JSON object." } });
    }

    if (body.action === "list") {
      try {
        const schools = await withIdentityAccess(
          pool,
          async (db) => {
            const res = await db.query<{ schools: unknown[] }>(`SELECT public.platform_console_list_schools() AS schools`);
            return Array.isArray(res.rows[0]?.schools) ? res.rows[0]!.schools : [];
          },
          { acquireTimeoutMs: app.appConfig.poolAcquireTimeoutMs },
        );
        return reply.status(200).send({
          generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          schools,
        });
      } catch (err) {
        logError("platform_schools_list_failed", { error_class: err instanceof Error ? err.name : typeof err });
        return reply.status(500).send({ error: { code: "internal_error", message: "Could not list the schools. Try again." } });
      }
    }

    if (body.action === "set_status") {
      const { school_id, status, reason, actor_email } = body;
      if (typeof school_id !== "string" || !UUID.test(school_id)) {
        return reply.status(400).send({ error: { code: "invalid_school_id", message: "school_id must be a school's ID (a UUID)." } });
      }
      if (typeof status !== "string" || !status) {
        return reply.status(400).send({ error: { code: "invalid_status", message: 'status must be "suspended" or "active".' } });
      }
      if (!SETTABLE_STATUSES.has(status)) {
        return reply.status(422).send({
          error: { code: "status_not_settable", message: 'Only "suspended" and "active" can be set from the Figbloom console.' },
        });
      }
      if (reason !== undefined && reason !== null && typeof reason !== "string") {
        return reply.status(400).send({ error: { code: "invalid_reason", message: "reason must be text." } });
      }
      const why = typeof reason === "string" ? reason.trim() : "";
      if (status === "suspended" && !why) {
        return reply.status(400).send({ error: { code: "reason_required", message: "Give a reason for suspending the school." } });
      }
      if (why.length > MAX_REASON_LENGTH) {
        return reply.status(400).send({
          error: { code: "reason_too_long", message: `The reason must be ${MAX_REASON_LENGTH} characters or fewer.` },
        });
      }
      const actor = typeof actor_email === "string" ? actor_email.trim() : "";
      if (!actor || actor.length > 254 || !EMAIL.test(actor)) {
        return reply.status(400).send({
          error: { code: "invalid_actor_email", message: "actor_email must be the email address of the person making the change." },
        });
      }

      try {
        const result = await withIdentityAccess(
          pool,
          async (db) => {
            const res = await db.query<{ result: { outcome: string; school?: unknown } }>(
              `SELECT public.platform_console_set_school_status($1::uuid, $2::text, $3::text, $4::text) AS result`,
              [school_id, status, why || null, actor],
            );
            return res.rows[0]?.result;
          },
          { acquireTimeoutMs: app.appConfig.poolAcquireTimeoutMs },
        );
        switch (result?.outcome) {
          case "ok":
            return reply.status(200).send({ school: result.school });
          case "not_found":
            return reply.status(404).send({ error: { code: "school_not_found", message: "There is no school with that ID." } });
          case "already":
            return reply.status(409).send({ error: { code: "already_in_status", message: "The school is already suspended." } });
          case "not_suspended":
            return reply.status(409).send({
              error: { code: "not_suspended", message: "The school isn't suspended, so there is nothing to reactivate." },
            });
          case "organization_suspended":
            return reply.status(422).send({
              error: {
                code: "status_not_settable",
                message: "The school's organization is suspended. Reactivate the organization instead.",
              },
            });
          case "not_settable":
            return reply.status(422).send({
              error: {
                code: "status_not_settable",
                message:
                  status === "suspended"
                    ? "Only a school that is active, on trial or overdue can be suspended from the Figbloom console."
                    : `"${status}" can't be set from the Figbloom console.`,
              },
            });
          default:
            return reply.status(500).send({
              error: { code: "internal_error", message: "Could not change the school's status. Try again." },
            });
        }
      } catch (err) {
        logError("platform_schools_set_status_failed", { error_class: err instanceof Error ? err.name : typeof err });
        return reply.status(500).send({
          error: { code: "internal_error", message: "Could not change the school's status. Try again." },
        });
      }
    }

    return reply.status(400).send({ error: { code: "unknown_action", message: 'The action must be "list" or "set_status".' } });
  });
}
