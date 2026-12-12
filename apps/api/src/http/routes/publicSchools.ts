import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { withIdentityAccess } from "../../db/identityAccess.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { consumeAuthToken } from "../../modules/auth/rateLimit.js";
import { rateLimitBucketForIp } from "../../modules/auth/rateLimitBuckets.js";
import {
  findSchoolBySlug,
  SCHOOL_SEARCH_MAX_LEN,
  SCHOOL_SEARCH_MIN_LEN,
  SCHOOL_SLUG_RE,
  searchPublicSchools,
} from "../../modules/tenancy/publicSchoolLookup.js";
import { clientIp } from "../clientIp.js";
import { notFound } from "../errors.js";
import { parseOrThrow } from "../validation.js";
import { junkBucketAddress } from "./mpesa.js";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const SlugParams = z.strictObject({ slug: z.string().regex(SCHOOL_SLUG_RE) });
const SearchQuery = z.strictObject({
  // The control-character check comes BEFORE trim(): trim() removes a trailing newline or tab, which would let "school\n" through.
  q: z
    .string()
    .refine((s) => !hasControlChars(s), "Invalid characters")
    .trim()
    .min(SCHOOL_SEARCH_MIN_LEN)
    .max(SCHOOL_SEARCH_MAX_LEN),
});

/**
 * Public school lookup and search (docs/PUBLIC-SCHOOL-LOOKUP.md). No session, no tenant header: a learner, parent
 * or driver who was handed a login id needs the school's id before they can sign in.
 *
 * - `GET /v1/public/schools?q=...`: bounded, rate-limited (`school_search:ip:<address>`) name/slug search returning
 *   at most 10 open (`active`, `trial`, `overdue`) schools with `{ tenant_id, slug, name }`.
 * - `GET /v1/public/schools/:slug`: exact-slug lookup (`school_lookup:ip:<address>`) returning `{ tenant_id, name }`
 *   or 404 (and auditing misses).
 */
export async function registerPublicSchoolRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/public/schools", async (request) => {
    const { q } = parseOrThrow(SearchQuery, request.query ?? {}, "Invalid school search query");
    const ip = clientIp(request);
    const config = app.appConfig;
    return withIdentityAccess(
      pool,
      async (db) => {
        await consumeAuthToken(db, config, rateLimitBucketForIp("school_search:ip", junkBucketAddress(ip)));
        const schools = await searchPublicSchools(db, q);
        return { schools };
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
  });

  app.get("/v1/public/schools/:slug", async (request) => {
    const { slug } = parseOrThrow(SlugParams, request.params, "Invalid school address");
    const ip = clientIp(request);
    const config = app.appConfig;
    return withIdentityAccess(
      pool,
      async (db) => {
        await consumeAuthToken(db, config, rateLimitBucketForIp("school_lookup:ip", junkBucketAddress(ip)));
        const school = await findSchoolBySlug(db, slug);
        if (!school) {
          // Autocommit (no transaction here), so the event stays although the request ends in a 404.
          await recordSecurityEvent(db, { eventType: "auth.school_lookup.missed", detail: { slug }, ip });
          throw notFound();
        }
        return { tenant_id: school.tenant_id, name: school.name };
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
  });
}
