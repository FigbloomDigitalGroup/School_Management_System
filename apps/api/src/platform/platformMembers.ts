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
 */
export async function enqueueAllStaffMembershipsForUser(
  db: Pick<Db, "query">,
  userId: string,
  sub: string,
): Promise<number> {
  if (!sub.trim()) return 0;
  const rows = await db.query<{ tenant_id: string; role: string }>(
    `SELECT sm.tenant_id, sm.role
       FROM school_memberships sm
       JOIN platform_school_links l ON l.tenant_id = sm.tenant_id
      WHERE sm.user_id = $1
        AND sm.archived_at IS NULL
        AND sm.role IN ('school_admin', 'teacher', 'staff')`,
    [userId],
  );
  for (const row of rows.rows) {
    await enqueuePlatformMemberSync(db, {
      tenantId: row.tenant_id,
      userId,
      sub,
      active: true,
      isAdmin: row.role === "school_admin",
    });
  }
  return rows.rows.length;
}
