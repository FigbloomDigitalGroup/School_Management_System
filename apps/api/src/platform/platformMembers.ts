import type { Db } from "../db/pool.js";

export async function enqueuePlatformMemberSync(
  db: Pick<Db, "query">,
  input: {
    tenantId: string;
    userId: string;
    sub: string;
    active: boolean;
    isAdmin: boolean;
  },
): Promise<void> {
  if (!input.sub.trim()) return;
  await db.query(
    `SELECT public.platform_sync_enqueue('member', NULL, $1::uuid, $2::jsonb)`,
    [
      input.tenantId,
      JSON.stringify({
        user_id: input.userId,
        sub: input.sub.trim(),
        status: input.active ? "active" : "removed",
        is_admin: input.isAdmin,
      }),
    ],
  );
}

/**
 * Enqueues `member` sync rows for every linked school where the user has an active
 * staff/admin membership (triggered when a user is linked to Figbloom).
 *
 * The schools are found inside `platform_member_enqueue_for_user` (migration 170, a narrow definer
 * function) because the caller is on the identity plane: `school_memberships` and
 * `platform_school_links` are tenant tables, and without a tenant context their row security
 * returns no rows. The sub comes from the user's own active Figbloom identity, inside the function.
 * Returns how many rows were queued.
 */
export async function enqueueAllStaffMembershipsForUser(db: Pick<Db, "query">, userId: string): Promise<number> {
  const res = await db.query<{ queued: number | string | null }>(
    `SELECT public.platform_member_enqueue_for_user($1::uuid) AS queued`,
    [userId],
  );
  return Number(res.rows[0]?.queued ?? 0);
}
