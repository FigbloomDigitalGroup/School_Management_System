import type { Db } from "../db/pool.js";
import type { PlatformTokenClient } from "./platformClient.js";

export interface PlatformUserResult {
  sub: string;
  created: boolean;
}

/**
 * Finds or creates a Figbloom customer-pool account via the Platform API (`POST /users`).
 */
export async function ensurePlatformFigbloomUser(
  client: Pick<PlatformTokenClient, "call">,
  input: { email: string; name?: string | null },
): Promise<PlatformUserResult> {
  const email = input.email.trim().toLowerCase();
  const payload: Record<string, unknown> = { email };
  if (input.name && input.name.trim()) payload.name = input.name.trim();
  const answer = (await client.call("POST", "/users", payload)) as
    | { sub?: unknown; id?: unknown; user_id?: unknown; created?: unknown }
    | undefined;
  const subRaw = answer?.sub ?? answer?.user_id ?? answer?.id;
  if (typeof subRaw !== "string" || !subRaw.trim()) {
    throw new Error("Platform POST /users did not return a user sub");
  }
  return { sub: subRaw.trim(), created: answer?.created === true };
}

export async function linkStaffFigbloomUser(
  db: Pick<Db, "query">,
  client: Pick<PlatformTokenClient, "call">,
  input: { userId: string; email: string; name?: string | null; source?: string },
): Promise<{ sub: string; created: boolean; outcome: string }> {
  const ensured = await ensurePlatformFigbloomUser(client, {
    email: input.email,
    name: input.name,
  });
  const res = await db.query<{ res: { outcome?: string } }>(
    `SELECT public.auth_link_figbloom_identity($1::uuid, $2::text, $3::text, $4::text) AS res`,
    [input.userId, ensured.sub, input.email.trim().toLowerCase(), input.source ?? "backfill"],
  );
  return {
    sub: ensured.sub,
    created: ensured.created,
    outcome: res.rows[0]?.res?.outcome ?? "unknown",
  };
}
