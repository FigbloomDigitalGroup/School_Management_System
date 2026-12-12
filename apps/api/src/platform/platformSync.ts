import { createHmac, timingSafeEqual } from "node:crypto";
import { PlatformError, type PlatformTokenClient } from "./platformClient.js";

export interface SyncDb {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

/**
 * Automatic platform sync (`platform-sync`) and signed platform webhook verification
 * (`platform-decisions`, `platform-events`), replacing Supabase's `pg_cron` + `pg_net` + Edge Functions.
 */
export interface SyncQueueRow {
  id: string;
  kind: "organization" | "school" | "staff_event" | "member";
  organization_id: string | null;
  tenant_id: string | null;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface PlatformSyncReport {
  claimed: number;
  sent: number;
  events: number;
  deferred: number;
  adopted: number;
  failed: Array<{ id: string; kind: string; code: string }>;
}

const MAX_WEBHOOK_AGE_SECONDS = 300;

export function verifyPlatformWebhookSignature(input: {
  secret: string;
  rawBody: string;
  signatureHeader: string | undefined;
  timestampHeader: string | undefined;
  nowMs?: number;
}): boolean {
  if (!input.secret || input.secret.length < 32) return false;
  if (!input.signatureHeader || !input.timestampHeader) return false;
  const ts = Number(input.timestampHeader.trim());
  if (!Number.isFinite(ts) || ts <= 0) return false;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > MAX_WEBHOOK_AGE_SECONDS) return false;

  const sig = input.signatureHeader.trim();
  const hex = sig.startsWith("sha256=") ? sig.slice(7) : sig;
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;

  const expected = createHmac("sha256", input.secret).update(`${Math.trunc(ts)}.${input.rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(hex.toLowerCase(), "utf8"), Buffer.from(expected, "utf8"));
}

function backoffSeconds(attempts: number): number {
  return Math.min(3600, 60 * 2 ** Math.min(attempts, 6));
}

export async function processPlatformSyncQueue(
  pool: SyncDb,
  client: PlatformTokenClient,
  opts: { limit?: number; decisionsEnabled?: boolean } = {},
): Promise<PlatformSyncReport> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const claimedRes = await pool.query<SyncQueueRow>(`SELECT * FROM public.platform_sync_claim_due($1::integer)`, [limit]);
  const rows = claimedRes.rows;
  const report: PlatformSyncReport = { claimed: rows.length, sent: 0, events: 0, deferred: 0, adopted: 0, failed: [] };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    try {
      if (row.kind === "organization" && row.organization_id) {
        const orgRes = await pool.query<{ id: string; name: string; status: string; created_at: Date }>(
          `SELECT id, name, status, created_at FROM organizations WHERE id = $1`,
          [row.organization_id],
        );
        const org = orgRes.rows[0];
        if (!org) {
          await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
          continue;
        }
        const answer = (await client.call("PUT", `/organizations/${org.id}`, {
          name: org.name,
          created_at: org.created_at.toISOString(),
          ...row.payload,
        })) as { organization_id?: string; id?: string; status?: string; status_reason?: string } | undefined;

        await pool.query(`SELECT public.platform_org_link_upsert($1::uuid, $2::text)`, [
          org.id,
          answer?.organization_id ?? answer?.id ?? null,
        ]);
        if (opts.decisionsEnabled && answer?.status && answer.status !== org.status) {
          const applied = await pool.query<{ res: { outcome: string } }>(
            `SELECT public.platform_org_decision_apply($1::uuid, $2::text, $3::text, 'platform:registration', NULL, NULL) AS res`,
            [org.id, answer.status, answer.status_reason ?? null],
          );
          if (applied.rows[0]?.res?.outcome === "applied") report.adopted += 1;
        }
        await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
        report.sent += 1;
      } else if (row.kind === "school" && row.tenant_id) {
        const tRes = await pool.query<{ id: string; name: string; slug: string; organization_id: string; created_at: Date }>(
          `SELECT id, name, slug, organization_id, created_at FROM tenants WHERE id = $1`,
          [row.tenant_id],
        );
        const t = tRes.rows[0];
        if (!t) {
          await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
          continue;
        }
        const answer = (await client.call("PUT", `/tenants/${t.id}`, {
          name: t.name,
          slug: t.slug,
          organization_local_id: t.organization_id,
          created_at: t.created_at.toISOString(),
          ...row.payload,
        })) as { tenant_id?: string; id?: string } | undefined;

        await pool.query(`SELECT public.platform_school_link_upsert($1::uuid, $2::text, NULL, NULL)`, [
          t.id,
          answer?.tenant_id ?? answer?.id ?? null,
        ]);
        await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
        report.sent += 1;
      } else if (row.kind === "staff_event") {
        await client.call("POST", "/events", row.payload);
        await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
        report.sent += 1;
        report.events += 1;
      } else if (row.kind === "member" && row.tenant_id) {
        const sub = typeof row.payload.sub === "string" ? row.payload.sub.trim() : "";
        if (!sub) {
          await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
          continue;
        }
        try {
          await client.call("PUT", `/tenants/${row.tenant_id}/members`, {
            sub,
            status: row.payload.status === "active" ? "active" : "removed",
            is_admin: Boolean(row.payload.is_admin),
          });
          await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
          report.sent += 1;
        } catch (memberErr) {
          if (memberErr instanceof PlatformError && memberErr.status === 404) {
            // Tenant not linked on platform or unknown Cognito sub: drop cleanly per PLATFORM.md.
            await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
            continue;
          }
          throw memberErr;
        }
      } else {
        await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, true, NULL, NULL)`, [row.id]);
      }
    } catch (err) {
      const retryable = err instanceof PlatformError ? err.retryable : false;
      const code = err instanceof PlatformError ? err.code : "sync_error";
      const next = new Date(Date.now() + backoffSeconds(row.attempts) * 1000).toISOString();
      await pool.query(`SELECT public.platform_sync_mark_result($1::uuid, false, $2::text, $3::timestamptz)`, [row.id, code, next]);
      report.failed.push({ id: row.id, kind: row.kind, code });
      if (retryable && err instanceof PlatformError && err.status === 0) {
        report.deferred += rows.length - i - 1;
        break;
      }
    }
  }
  return report;
}

export async function reconcilePlatformDecisions(
  pool: SyncDb,
  client: PlatformTokenClient,
  opts: { limit?: number; decisionsEnabled?: boolean } = {},
): Promise<{ checked: number; adopted: number }> {
  if (!opts.decisionsEnabled) return { checked: 0, adopted: 0 };
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const orgs = await pool.query<{ id: string; status: string }>(
    `SELECT o.id, o.status
       FROM organizations o
       JOIN platform_organization_links l ON l.organization_id = o.id
      ORDER BY l.last_synced_at NULLS FIRST, o.created_at
      LIMIT $1`,
    [limit],
  );
  let checked = 0;
  let adopted = 0;
  for (const org of orgs.rows) {
    checked += 1;
    try {
      const answer = (await client.call("GET", `/organizations/${org.id}`)) as
        | { status?: string; status_reason?: string }
        | undefined;
      if (answer?.status && answer.status !== org.status) {
        const applied = await pool.query<{ res: { outcome: string } }>(
          `SELECT public.platform_org_decision_apply($1::uuid, $2::text, $3::text, 'platform:reconcile', NULL, NULL) AS res`,
          [org.id, answer.status, answer.status_reason ?? null],
        );
        if (applied.rows[0]?.res?.outcome === "applied") adopted += 1;
      }
      await pool.query(`SELECT public.platform_org_link_upsert($1::uuid, NULL)`, [org.id]);
    } catch {
      // Non-fatal: next hourly reconcile picks up remaining rows.
    }
  }
  return { checked, adopted };
}

export async function backfillPreview(pool: SyncDb): Promise<{ organizations: number; schools: number }> {
  const orgCount = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM organizations`);
  const schoolCount = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM tenants`);
  return { organizations: orgCount.rows[0]?.n ?? 0, schools: schoolCount.rows[0]?.n ?? 0 };
}
