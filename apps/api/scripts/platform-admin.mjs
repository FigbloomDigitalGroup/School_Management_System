#!/usr/bin/env node
// Operator control of EXTRA platform (super) administrators: add one for a bounded job, retire it afterwards. Run through the
// ops task:
//
//   MIGRATION_DATABASE_URL=postgresql://<owner>@<host>/<db> \
//   PLATFORM_ADMIN_ACTION=add|retire PLATFORM_ADMIN_EMAIL=person@example.org \
//   PLATFORM_ADMIN_REASON="who asked, who approved, why" FIGBLOOM_PLATFORM_ADMIN_CONFIRM=yes \
//   [PLATFORM_ADMIN_NAME="Full Name"] node scripts/platform-admin.mjs
//
// Why it exists: bootstrap-admin makes the FIRST super administrator and refuses once one exists, and nothing in the product
// adds another. A bounded job that only a super administrator can do through the API (the copy of a school from the old
// system) needs a short-lived one, and nothing could retire it afterwards.
//
// add     creates a NEW user (status 'invited', no usable password), gives it the super_admin platform role, and prints a
//         single-use 30-minute setup token once (the same as bootstrap-admin). The person completes setup with
//         POST /v1/auth/password-reset/complete and, where two-step is enforced (production), enrols it at the first sign-in.
//         Refuses when the e-mail already belongs to a user (it never promotes or touches an existing account).
// retire  takes the super_admin role away from that person, disables the account, signs it out everywhere and revokes its
//         unused tokens. Refuses unless the person holds the role, and refuses to retire the LAST active super administrator
//         (the platform is never left without one).
//
// Both need FIGBLOOM_PLATFORM_ADMIN_CONFIRM=yes and a reason (who asked, who approved, why: 10-500 characters), run in ONE
// transaction, and write an audit event ('platform.admin.added' / 'platform.admin.retired') carrying the reason. Nothing here
// ever prints or changes a password, and a refusal writes nothing.
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";

const url = process.env.MIGRATION_DATABASE_URL;
const action = (process.env.PLATFORM_ADMIN_ACTION ?? "").trim();
const email = (process.env.PLATFORM_ADMIN_EMAIL ?? "").trim().toLowerCase();
const name = (process.env.PLATFORM_ADMIN_NAME ?? "").trim() || email;
const reason = (process.env.PLATFORM_ADMIN_REASON ?? "").trim();
if (!url) refuse("MIGRATION_DATABASE_URL (the migrator/owner connection) is required");
if (action !== "add" && action !== "retire") refuse("PLATFORM_ADMIN_ACTION must be add or retire");
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) refuse("PLATFORM_ADMIN_EMAIL must be one valid e-mail address");
if (name.length > 120) refuse("PLATFORM_ADMIN_NAME must be 120 characters or fewer");
if (reason.length < 10 || reason.length > 500) refuse("PLATFORM_ADMIN_REASON must say who asked, who approved and why (10-500 characters)");
if (process.env.FIGBLOOM_PLATFORM_ADMIN_CONFIRM !== "yes") refuse(`set FIGBLOOM_PLATFORM_ADMIN_CONFIRM=yes to confirm you want to ${action} this platform administrator`);

class Refused extends Error {}

const pool = new pg.Pool({ connectionString: url, max: 1 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  // Serialise with every other change to the set of super administrators (bootstrap-admin takes the same lock).
  await client.query("LOCK TABLE public.platform_roles IN SHARE ROW EXCLUSIVE MODE");
  if (action === "add") await add(client);
  else await retire(client);
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK").catch(() => undefined);
  if (err instanceof Refused) refuse(err.message);
  throw err;
} finally {
  client.release();
  await pool.end();
}

async function add(db) {
  const dupe = await db.query("SELECT 1 FROM public.users WHERE lower(email) = $1", [email]);
  if (dupe.rowCount > 0) throw new Refused("that e-mail already belongs to a user; this task only creates new accounts and never promotes one");
  const userId = (
    await db.query(
      "INSERT INTO public.users (email, password_hash, full_name, status, must_change_password) VALUES ($1, '!', $2, 'invited', false) RETURNING id",
      [email, name],
    )
  ).rows[0].id;
  await db.query("INSERT INTO public.platform_roles (user_id, role) VALUES ($1, 'super_admin')", [userId]);
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  await db.query(
    "INSERT INTO public.account_tokens (kind, token_hash, user_id, email, created_by, expires_at) VALUES ('password_reset', $1, $2, $3, NULL, now() + interval '30 minutes')",
    [hash, userId, email],
  );
  await audit(db, "platform.admin.added", { targetUserId: userId });
  console.log(`Platform administrator added: ${email}.`);
  console.log("SETUP TOKEN (shown once, valid 30 minutes, single use):");
  console.log(token);
}

async function retire(db) {
  const found = (await db.query("SELECT u.id, u.status FROM public.users u WHERE lower(u.email) = $1 FOR UPDATE", [email])).rows[0];
  if (!found) throw new Refused("no user has that e-mail address");
  const role = await db.query("SELECT 1 FROM public.platform_roles WHERE user_id = $1 AND role = 'super_admin'", [found.id]);
  if (role.rowCount === 0) throw new Refused("that user is not a platform administrator");
  const others = await db.query(
    `SELECT count(*)::int AS n FROM public.platform_roles r JOIN public.users u ON u.id = r.user_id
      WHERE r.role = 'super_admin' AND u.status = 'active' AND u.id <> $1`,
    [found.id],
  );
  if (others.rows[0].n < 1) throw new Refused("that is the last active platform administrator; the platform is never left without one");
  await db.query("DELETE FROM public.platform_roles WHERE user_id = $1", [found.id]);
  await db.query("UPDATE public.users SET status = 'disabled', updated_at = now() WHERE id = $1", [found.id]);
  const sessions = await db.query("UPDATE public.sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id", [found.id]);
  const tokens = await db.query(
    "UPDATE public.account_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id",
    [found.id],
  );
  await audit(db, "platform.admin.retired", { targetUserId: found.id, sessionsRevoked: sessions.rowCount, tokensRevoked: tokens.rowCount });
  console.log(`Platform administrator retired: ${email} (role removed, account disabled, ${sessions.rowCount} sessions signed out, ${tokens.rowCount} unused tokens revoked).`);
}

async function audit(db, eventType, detail) {
  await db.query("INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail) VALUES (NULL, NULL, $1, $2::jsonb)", [
    eventType,
    JSON.stringify({ ...detail, reason, via: "platform-admin.mjs" }),
  ]);
}

function refuse(message) {
  console.error(`platform-admin refused: ${message}`);
  process.exit(2);
}
