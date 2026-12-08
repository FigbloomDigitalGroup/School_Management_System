#!/usr/bin/env node
/**
 * One-off Cognito identity backfill for active staff, organization admins, and super admins
 * (figbloom-accounting docs/PLATFORM.md: `figbloom:backfill`).
 *
 * Dry-run by default: lists eligible accounts needing a `figbloom_cognito` link.
 * Pass `--apply` to call Platform `POST /users` and store `external_identities` rows via
 * `public.auth_link_figbloom_identity`. Any pre-existing Figbloom accounts (`created: false`)
 * are listed by user ID so ops can verify `email_verified` in Cognito before flipping
 * `COGNITO_SIGN_IN=on`.
 */
import { loadConfig, loadDotEnvForLocal } from "../dist/config.js";
import { createPool, runtimePoolOptions } from "../dist/db/pool.js";
import { PlatformTokenClient, platformTokenConfigFrom } from "../dist/platform/platformClient.js";
import { linkStaffFigbloomUser } from "../dist/platform/figbloomUsers.js";

async function main() {
  const apply = process.argv.includes("--apply");
  loadDotEnvForLocal();
  const config = loadConfig();

  const pool = createPool(runtimePoolOptions(config));
  try {
    const candidates = await pool.query<{
      id: string;
      email: string;
      full_name: string;
    }>(
      `SELECT u.id, u.email, u.full_name
         FROM users u
        WHERE u.status = 'active'
          AND u.email IS NOT NULL
          AND u.email !~ '\\.(internal|invalid)$'
          AND (
            EXISTS (SELECT 1 FROM platform_roles pr WHERE pr.user_id = u.id)
            OR EXISTS (SELECT 1 FROM organization_memberships om WHERE om.user_id = u.id)
            OR EXISTS (
              SELECT 1 FROM school_memberships sm
               WHERE sm.user_id = u.id
                 AND sm.archived_at IS NULL
                 AND sm.role IN ('school_admin', 'teacher', 'staff')
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM external_identities ei
             WHERE ei.user_id = u.id
               AND ei.provider = 'figbloom_cognito'
               AND ei.status = 'active'
          )
        ORDER BY u.created_at, u.id`,
    );

    console.log(
      JSON.stringify({
        mode: apply ? "apply" : "dry-run",
        unlinkedStaffCount: candidates.rows.length,
        userIds: candidates.rows.map((r) => r.id),
      }),
    );

    if (!apply) {
      console.log("Dry-run only. Pass --apply with PLATFORM_CLIENT_ID/SECRET/TOKEN_URL/API_URL to link.");
      return;
    }

    const tokenCfg = platformTokenConfigFrom(config);
    if (!tokenCfg || !tokenCfg.apiUrl) {
      throw new Error("PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET, PLATFORM_TOKEN_URL and PLATFORM_API_URL are required for --apply.");
    }
    const client = new PlatformTokenClient(tokenCfg);
    const existingVerifyNeeded = [];
    let linkedCount = 0;

    for (const row of candidates.rows) {
      const out = await linkStaffFigbloomUser(pool, client, {
        userId: row.id,
        email: row.email,
        name: row.full_name,
        source: "figbloom-backfill",
      });
      if (out.outcome === "linked") linkedCount += 1;
      if (!out.created) {
        existingVerifyNeeded.push({ userId: row.id, outcome: out.outcome });
      }
    }

    console.log(
      JSON.stringify({
        mode: "apply",
        linkedCount,
        existingFigbloomAccountsNeedingVerifiedEmailCheck: existingVerifyNeeded,
      }),
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
