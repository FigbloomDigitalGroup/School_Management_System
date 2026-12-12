#!/usr/bin/env node
// Re-create ONE school from the old system, with its first administrator's existing password, and send nobody anything.
// Run through the ops task (infra/README.md, "Operator commands"):
//
//   MIGRATION_DATABASE_URL=postgresql://<owner>@<host>/<db> FIGBLOOM_LEGACY_SCHOOL_CONFIRM=yes \
//   LEGACY_SCHOOL_REASON="who asked, who approved, why" \
//   LEGACY_SCHOOL_NAME="School Name" LEGACY_SCHOOL_SLUG=school-name LEGACY_ORGANIZATION_NAME="Organization Name" \
//   LEGACY_ADMIN_EMAIL=admin@example.org LEGACY_ADMIN_NAME="Admin Name" LEGACY_ADMIN_PASSWORD_HASH='$2a$10$...' \
//   node scripts/legacy-school.mjs
//
// Why it exists: a school that was already on the old system (the self-hosted Supabase) and has to be on this one without its
// people being told anything. The normal way in, `POST /v1/platform/schools`, e-mails the administrator an invitation and makes
// them choose a new password. Here the administrator keeps the password they already know: the old system stored it as a
// bcrypt hash, and the API accepts such a hash for checking only (identity/password.ts, verifyLegacyBcrypt) and swaps it for an
// Argon2id one at the first successful sign-in.
//
// What it does, in ONE transaction (all or nothing):
//   * the organization (a group owner, active) and the school (made 'onboarding', then 'active' in the same transaction, which
//     is what the first administrator accepting an invitation does);
//   * the administrator's NEW user: status 'active', the e-mail given, the bcrypt hash given, no forced password change;
//   * the administrator's school membership (role school_admin, login id AD-0001) and their organization membership
//     (org_admin), because the old account was an organization administrator who also ran the school;
//   * a `platform.school.restored` audit event that carries the reason, the new ids and the hash FORMAT, never the hash.
// It sends no e-mail, issues no token and prints no secret.
//
// Safety:
//   * refuses unless FIGBLOOM_LEGACY_SCHOOL_CONFIRM is exactly "yes" and a reason of 10-500 characters is given;
//   * the hash must be a bcrypt hash (cost 4-12) and nothing else: a plaintext password, or any other format, is refused, so a
//     password can never be passed here by mistake;
//   * it only ever CREATES. It refuses when the school's web address, its organization's address or the administrator's e-mail
//     is already in use, so it can never take over, reset or overwrite anything;
//   * the hash travels through the deploy like every other variable of the ops task (infra/lib/ops-run.ts says "never a secret"
//     because task overrides are visible to anyone who can describe the task): this command is the one deliberate exception,
//     it is a salted hash and not the password, and it is meant for a single run per school. Say so in the reason you give.
import pg from "pg";

class Refused extends Error {}

const SLUG = /^[a-z0-9][a-z0-9-]{2,35}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// $2a$ (what the old system wrote), $2b$ or $2y$; a two-digit cost of 04..12; 22 characters of salt and 31 of hash.
const BCRYPT = /^\$2[aby]\$(0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}$/;

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) refuse("MIGRATION_DATABASE_URL (the migrator/owner connection) is required");
if (process.env.FIGBLOOM_LEGACY_SCHOOL_CONFIRM !== "yes") {
  refuse("set FIGBLOOM_LEGACY_SCHOOL_CONFIRM=yes to confirm this school and its administrator are to be created from the old system without any e-mail");
}
const input = readInput(process.env);

const pool = new pg.Pool({ connectionString: url, max: 1 });
const client = await pool.connect();
try {
  await client.query("BEGIN");

  const taken = async (sql, params, what) => {
    if ((await client.query(sql, params)).rowCount > 0) throw new Refused(`${what} is already in use; nothing was changed (this command only creates)`);
  };
  await taken("SELECT 1 FROM public.tenants WHERE slug = $1", [input.slug], `the web address "${input.slug}"`);
  await taken("SELECT 1 FROM public.organizations WHERE slug = $1", [`${input.slug}-org`], `the organization address "${input.slug}-org"`);
  await taken("SELECT 1 FROM public.users WHERE lower(email) = $1", [input.email], "that administrator e-mail address");

  const org = (
    await client.query(
      "INSERT INTO public.organizations (name, slug, kind, status) VALUES ($1, $2, 'group_owner', 'active') RETURNING id",
      [input.organizationName, `${input.slug}-org`],
    )
  ).rows[0].id;
  const school = (
    await client.query("INSERT INTO public.tenants (organization_id, name, slug, status) VALUES ($1, $2, $3, 'onboarding') RETURNING id", [
      org, input.schoolName, input.slug,
    ])
  ).rows[0].id;
  const user = (
    await client.query(
      "INSERT INTO public.users (email, password_hash, full_name, status, must_change_password) VALUES ($1, $2, $3, 'active', false) RETURNING id",
      [input.email, input.hash, input.adminName],
    )
  ).rows[0].id;
  await client.query("INSERT INTO public.school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0001')", [user, school]);
  await client.query("INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')", [user, org]);
  // What accepting the first administrator's invitation does to the school (account_accept_invitation).
  await client.query("UPDATE public.tenants SET status = 'active' WHERE id = $1 AND status = 'onboarding'", [school]);
  await client.query(
    "INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail) VALUES (NULL, $1, 'platform.school.restored', $2::jsonb)",
    [school, JSON.stringify({ organizationId: org, adminUserId: user, passwordHashFormat: "bcrypt", emailSent: false, reason: input.reason, via: "legacy-school.mjs" })],
  );
  await client.query("COMMIT");

  console.log(`school "${input.slug}" created and active: tenant ${school}, organization ${org}`);
  console.log(`administrator ${user}: school administrator (AD-0001) and organization administrator, signs in by e-mail with the password they already have`);
  console.log("no e-mail was sent, no token was issued, and the password hash was not printed. At their first sign-in the hash is replaced by an Argon2id one.");
} catch (err) {
  await client.query("ROLLBACK").catch(() => undefined);
  if (err instanceof Refused) refuse(err.message);
  if (err && err.code === "23505") refuse(`a record already exists that this run would duplicate (${err.constraint ?? "unique"}); nothing was changed`);
  // Never print the error itself: a database error's message and detail can quote the failing row, and the row holds the hash.
  const e = err && typeof err === "object" ? err : {};
  console.error(`legacy-school failed: database error ${e.code ?? "unknown"}${e.constraint ? ` (${e.constraint})` : ""}; nothing was changed`);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

function readInput(env) {
  const text = (name, min, max, what) => {
    const v = (env[name] ?? "").trim();
    if (v.length < min || v.length > max) refuse(`${name} must be ${what} (${min}-${max} characters)`);
    return v;
  };
  const schoolName = text("LEGACY_SCHOOL_NAME", 2, 160, "the school's name");
  const slug = (env.LEGACY_SCHOOL_SLUG ?? "").trim();
  if (!SLUG.test(slug)) refuse("LEGACY_SCHOOL_SLUG must be the school's web address (3-36 characters: a-z, 0-9, -; not starting with a dash)");
  const organizationName = text("LEGACY_ORGANIZATION_NAME", 2, 160, "the organization's name");
  const email = (env.LEGACY_ADMIN_EMAIL ?? "").trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) refuse("LEGACY_ADMIN_EMAIL is not a valid e-mail address");
  const adminName = (env.LEGACY_ADMIN_NAME ?? "").trim() || email;
  if (adminName.length > 160) refuse("LEGACY_ADMIN_NAME must be at most 160 characters");
  const hash = (env.LEGACY_ADMIN_PASSWORD_HASH ?? "").trim();
  if (!BCRYPT.test(hash)) refuse("LEGACY_ADMIN_PASSWORD_HASH must be a bcrypt hash ($2a$, $2b$ or $2y$, cost 04-12); a password or any other format is refused");
  const reason = text("LEGACY_SCHOOL_REASON", 10, 500, "who asked, who approved and why");
  return { schoolName, slug, organizationName, email, adminName, hash, reason };
}

function refuse(message) {
  console.error(`legacy-school refused: ${message}`);
  process.exit(2);
}
