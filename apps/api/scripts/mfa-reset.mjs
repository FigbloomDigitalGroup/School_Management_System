#!/usr/bin/env node
// Operator reset of ONE person's two-step sign-in. For the case no one in the product can fix: a person (typically the only
// platform administrator) who has lost their authenticator and has no recovery code left. Run through the ops task:
//
//   MIGRATION_DATABASE_URL=postgresql://<owner>@<host>/<db> \
//   MFA_RESET_EMAIL=person@example.org MFA_RESET_REASON="who asked, who approved, why" FIGBLOOM_MFA_RESET_CONFIRM=yes \
//   node scripts/mfa-reset.mjs
//
// * It never changes a password, a role or a membership, and it never prints a secret: the TOTP secret is not read at all.
// * One person, named by an exact e-mail address. Refuses when the confirmation variable is not exactly "yes", when the reason
//   (who asked, who approved, why: 10-500 characters) is missing, when no active user has that e-mail, or when that user has
//   no two-step enrolment (so a mistyped address cannot sign anyone out for nothing).
// * In ONE transaction it: disables the person's two-step factor (a half-finished enrolment too), invalidates their unused
//   recovery codes, signs them out everywhere (their sessions are revoked), clears their two-step throttle (so the earlier
//   wrong codes cannot slow the new enrolment), and writes an 'auth.mfa.operator_reset' audit event with the reason.
// * The person then signs in with their password and is asked to enrol again (a new QR code and eight new recovery codes).
//   Where two-step is enforced (production), nothing else is reachable until they do.
//
// This is the operator's version of POST /v1/auth/mfa/admin-reset (migration 088), which needs ANOTHER signed-in administrator
// and refuses to reset the caller's own account.
import pg from "pg";

const url = process.env.MIGRATION_DATABASE_URL;
const email = (process.env.MFA_RESET_EMAIL ?? "").trim().toLowerCase();
const reason = (process.env.MFA_RESET_REASON ?? "").trim();
if (!url) refuse("MIGRATION_DATABASE_URL (the migrator/owner connection) is required");
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) refuse("MFA_RESET_EMAIL must be one valid e-mail address");
if (reason.length < 10 || reason.length > 500) refuse("MFA_RESET_REASON must say who asked, who approved and why (10-500 characters)");
if (process.env.FIGBLOOM_MFA_RESET_CONFIRM !== "yes") refuse("set FIGBLOOM_MFA_RESET_CONFIRM=yes to confirm resetting this person's two-step sign-in");

class Refused extends Error {}

const pool = new pg.Pool({ connectionString: url, max: 1 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  const found = await client.query("SELECT id, status FROM public.users WHERE lower(email) = $1 FOR UPDATE", [email]);
  if (found.rowCount !== 1) throw new Refused("no user has that e-mail address");
  const { id: userId, status } = found.rows[0];
  if (status !== "active") throw new Refused(`that user is ${status}, not active: there is nothing to sign in to`);

  const factors = await client.query("UPDATE public.mfa_factors SET disabled_at = now() WHERE user_id = $1 AND disabled_at IS NULL RETURNING id", [userId]);
  if (factors.rowCount === 0) throw new Refused("that user has no two-step enrolment to reset");
  const codes = await client.query("UPDATE public.mfa_recovery_codes SET used_at = now() WHERE user_id = $1 AND used_at IS NULL RETURNING id", [userId]);
  const sessions = await client.query("UPDATE public.sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id", [userId]);
  await client.query("DELETE FROM public.auth_rate_buckets WHERE bucket_key = ANY($1::text[])", [[`mfa:user:${userId}`, `mfa-enroll:user:${userId}`]]);
  await client.query(
    "INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail) VALUES (NULL, NULL, 'auth.mfa.operator_reset', $1::jsonb)",
    [JSON.stringify({ targetUserId: userId, factorsDisabled: factors.rowCount, recoveryCodesInvalidated: codes.rowCount, sessionsRevoked: sessions.rowCount, reason, via: "mfa-reset.mjs" })],
  );
  await client.query("COMMIT");
  console.log(`Two-step sign-in reset for ${email}: ${factors.rowCount} factor disabled, ${codes.rowCount} recovery codes invalidated, ${sessions.rowCount} sessions signed out.`);
  console.log("Next: they sign in with their password and enrol again (a new QR code and eight new recovery codes to save).");
} catch (err) {
  await client.query("ROLLBACK").catch(() => undefined);
  if (err instanceof Refused) refuse(err.message);
  throw err;
} finally {
  client.release();
  await pool.end();
}

function refuse(message) {
  console.error(`mfa-reset refused: ${message}`);
  process.exit(2);
}
