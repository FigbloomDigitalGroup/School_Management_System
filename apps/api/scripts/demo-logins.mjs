#!/usr/bin/env node
// Give named people in ONE school a sign-in, for a DEMO school whose logins are meant to be shared (a head teacher, a group
// owner, a teacher, a parent, a learner, a driver, office staff). Run through the ops task:
//
//   MIGRATION_DATABASE_URL=postgresql://<owner>@<host>/<db> \
//   DEMO_SCHOOL_SLUG=kijani-ridge FIGBLOOM_DEMO_LOGINS_CONFIRM=yes \
//   DEMO_LOGINS='[{"login_id":"TC-0001","role":"teacher","name":"Full Name"}, ...]' \
//   [DEMO_ACTIVATE_SCHOOL=yes] [DEMO_STEP_CODE=123456|remove] node scripts/demo-logins.mjs
//
// Why it exists: the normal ways to make a login do not fit a demo school in production. An invitation is e-mailed (and its
// token is then not shown), and the demo's addresses are on a domain we do not control; a learner login made by the office
// has a random one-time password and must be changed at the first sign-in; and the invitation flow numbers the logins itself
// (a driver becomes DR-0001, never BD-0001).
//
// What it does, in ONE transaction (all or nothing), for each entry:
//   * creates a NEW user (status 'invited', no usable password) and the school membership with the login id you named;
//   * links the person to the record that already exists in the school, found by exact full name: the staff record (a
//     teacher, staff member, driver or head teacher), the guardian (a parent), or the learner (a student); a staff record
//     that is missing is created. A parent's guardian must already be linked to a learner; a learner must already exist;
//   * gives a staff member or teacher the admin areas you list ('visitors', 'medical', ...);
//   * for an 'org_admin' (a group owner): an organization membership for the school's organization;
//   * issues a single-use password-reset token that lasts 30 minutes, and prints it.
//
// A school made through the platform starts in 'onboarding' and becomes 'active' when its first invited administrator accepts
// the invitation. Here the head teacher is made by this task instead, so nobody accepts anything, and an onboarding school is
// hidden from the sign-in page's school search. With DEMO_ACTIVATE_SCHOOL=yes the same transaction does what that acceptance
// would: it moves the school from 'onboarding' to 'active' and writes a 'demo.school.activated' audit event. It refuses when the
// school has no administrator (an entry of this run counts), and it only ever touches an 'onboarding' school: one that is
// active, trial, overdue, stalled in setup or suspended is left exactly as it is.
//
// Two-step sign-in: administrators, a group owner and anyone holding the Fees area are always asked for a code (migration 088),
// which means an authenticator app and a QR code. For a demo school that is the wrong ask, so with DEMO_STEP_CODE=<six digits>
// each entry of the run that the API would ask for a code (it asks the database, public.auth_mfa_state, so the rule is the
// API's own) gets that ONE fixed code instead: a hash of it goes in public.mfa_demo_codes (migration 171), the sign-in screens
// show the code prompt, and the same code works every time. It applies to accounts the run just made AND to ones made earlier,
// active or not (that is the point: it never touches a password). It REFUSES an account that reaches anything outside this one
// school (a platform role, a membership of another school, or an organization that has another school), because a code
// everybody knows must never open a real school. It writes a 'demo.step_code.set' audit event per account and never prints the
// code. DEMO_STEP_CODE=remove takes the code away from the entries of the run (a 'demo.step_code.removed' event); the account
// then needs a real authenticator again. Roles the API asks for a code only because MFA_REQUIRED_ROLES says so are not covered.
//
// It NEVER chooses a password and it sends NO e-mail. The operator sets each password straight away through the API
// (POST /v1/auth/password-reset/complete), so the API's own password rules apply and the password never travels through the
// deploy. The token lines are the only secret in the output; they expire quickly and work once.
//
// Safety:
//   * One school, named by its slug; refuses when FIGBLOOM_DEMO_LOGINS_CONFIRM is not exactly "yes", when the school does not
//     exist or is suspended, and for anything it cannot match exactly (no record, two records of that name).
//   * It only ever creates NEW accounts. An e-mail address or login id that already belongs to somebody else is refused. A
//     person it made earlier that has not set a password yet gets a fresh token; one that is already active is left alone
//     (this task cannot reset an active account's password).
//   * Run it only for a school whose people may share a known password. It writes an audit event per login.
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";

const ROLES = ["school_admin", "teacher", "staff", "driver", "parent", "student", "org_admin"];
const STAFF_ROLES = ["school_admin", "teacher", "staff", "driver"];
const AREAS = [
  "people", "fees", "academics", "attendance", "transport", "communication",
  "inventory", "activities", "visitors", "medical", "leave", "audit", "discipline",
];
const LOGIN_ID = /^[A-Z]{2}-[0-9]{4}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_ENTRIES = 60;

class Refused extends Error {}

const url = process.env.MIGRATION_DATABASE_URL;
const slug = (process.env.DEMO_SCHOOL_SLUG ?? "").trim();
if (!url) refuse("MIGRATION_DATABASE_URL (the migrator/owner connection) is required");
if (!/^[a-z0-9-]{3,40}$/.test(slug)) refuse("DEMO_SCHOOL_SLUG must be the school's slug (3-40 characters: a-z, 0-9, -)");
if (process.env.FIGBLOOM_DEMO_LOGINS_CONFIRM !== "yes") {
  refuse("set FIGBLOOM_DEMO_LOGINS_CONFIRM=yes to confirm these logins are for a demo school that may share known passwords");
}
const entries = parseEntries(process.env.DEMO_LOGINS);
const activateRaw = (process.env.DEMO_ACTIVATE_SCHOOL ?? "").trim();
if (activateRaw !== "" && activateRaw !== "yes") refuse('DEMO_ACTIVATE_SCHOOL must be exactly "yes" (or left out)');
const activate = activateRaw === "yes";
// undefined = leave two-step alone; "remove" = take a demo code away; otherwise exactly six digits.
const stepRaw = (process.env.DEMO_STEP_CODE ?? "").trim();
if (stepRaw !== "" && stepRaw !== "remove" && !/^[0-9]{6}$/.test(stepRaw)) refuse('DEMO_STEP_CODE must be exactly six digits (like 123456), or "remove" (or left out)');
const stepCode = stepRaw === "" ? undefined : stepRaw;

const pool = new pg.Pool({ connectionString: url, max: 1 });
const client = await pool.connect();
const issued = [];
const notes = [];
let stepSet = 0;
try {
  await client.query("BEGIN");
  const school = (await client.query("SELECT id, organization_id, status FROM public.tenants WHERE slug = $1 FOR SHARE", [slug])).rows[0];
  if (!school) throw new Refused(`no school has the slug "${slug}"`);
  if (school.status === "suspended") throw new Refused(`the school "${slug}" is suspended`);

  for (const e of entries) {
    const key = e.login_id ?? e.email;
    const outcome = await makeLogin(client, school, e);
    if (outcome.token) issued.push({ key, role: e.role, token: outcome.token });
    notes.push(`${key} (${e.role}): ${outcome.note}`);
  }
  if (activate) notes.push(await activateSchool(client, school));
  await client.query("COMMIT");
  for (const n of notes) console.log(n);
  for (const t of issued) console.log(`TOKEN\t${t.key}\t${t.role}\t${t.token}`);
  if (stepCode !== undefined && stepCode !== "remove") console.log(`${stepSet} account(s) now sign in with the demo step code (the code itself is never printed).`);
  console.log(
    `${issued.length} sign-in token(s) issued for "${slug}" (single use, valid 30 minutes). Set each password now with ` +
      "POST /v1/auth/password-reset/complete; no e-mail was sent and no password was chosen here.",
  );
} catch (err) {
  await client.query("ROLLBACK").catch(() => undefined);
  if (err instanceof Refused) refuse(err.message);
  if (err && err.code === "23505") refuse(`a record already exists that this run would duplicate (${err.constraint ?? "unique"}); nothing was changed`);
  throw err;
} finally {
  client.release();
  await pool.end();
}

/** Moves an 'onboarding' school to 'active', as accepting the first administrator's invitation would. Nothing else is touched. */
async function activateSchool(db, school) {
  if (school.status !== "onboarding") return `school "${slug}": status is ${school.status}, left as it is (only an onboarding school is activated)`;
  const admin = await db.query(
    `SELECT 1 FROM public.school_memberships m JOIN public.users u ON u.id = m.user_id
      WHERE m.tenant_id = $1 AND m.role = 'school_admin' AND m.archived_at IS NULL AND u.status IN ('active', 'invited') LIMIT 1`,
    [school.id],
  );
  if (admin.rowCount === 0) throw new Refused(`the school "${slug}" has no administrator yet, so it is not activated (list a school_admin entry)`);
  await db.query("UPDATE public.tenants SET status = 'active' WHERE id = $1 AND status = 'onboarding'", [school.id]);
  await db.query(
    "INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail) VALUES (NULL, $1, 'demo.school.activated', $2::jsonb)",
    [school.id, JSON.stringify({ from: "onboarding", to: "active", via: "demo-logins.mjs" })],
  );
  return `school "${slug}": activated (was onboarding)`;
}

/** Creates (or, for a person made earlier who has not set a password yet, re-arms) one login. Returns the token or null. */
async function makeLogin(db, school, e) {
  const existing = await findExisting(db, school, e);
  if (existing) {
    if (existing.status !== "active" && existing.status !== "invited") throw new Refused(`${e.login_id ?? e.email}: the account exists but is ${existing.status}`);
    let token = null;
    let note = "already set up, left alone (this task never resets an active account)";
    if (existing.status === "invited") {
      await db.query("UPDATE public.account_tokens SET revoked_at = now() WHERE user_id = $1 AND kind = 'password_reset' AND used_at IS NULL AND revoked_at IS NULL", [existing.user_id]);
      token = await issueToken(db, existing.user_id, e.email ?? null);
      note = "made earlier, no password set yet: new token issued";
    }
    if (stepCode !== undefined) note += `; ${await applyStepCode(db, school, e, existing.user_id)}`;
    return { token, note };
  }

  const user = (
    await db.query(
      "INSERT INTO public.users (email, password_hash, full_name, status, must_change_password) VALUES ($1, '!', $2, 'invited', false) RETURNING id",
      [e.email ?? null, e.name],
    )
  ).rows[0].id;

  const link = e.role === "org_admin" ? await linkOrganization(db, school, user) : await linkSchool(db, school, e, user);

  await db.query(
    "INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail) VALUES (NULL, $1, 'demo.login.created', $2::jsonb)",
    [school.id, JSON.stringify({ userId: user, role: e.role, loginId: e.login_id ?? null, link, via: "demo-logins.mjs" })],
  );
  const token = await issueToken(db, user, e.email ?? null);
  let note = `created, ${link}`;
  if (stepCode !== undefined) note += `; ${await applyStepCode(db, school, e, user)}`;
  return { token, note };
}

/**
 * Gives the account the fixed demo step code (or takes it away, with DEMO_STEP_CODE=remove). Only for an account the API asks for
 * a code (public.auth_mfa_state decides, so the rule is the API's own), and never for one that reaches anything outside this one
 * school: a code everybody knows must not open a real school. Returns the note for the run's output; never the code.
 */
async function applyStepCode(db, school, e, userId) {
  const key = e.login_id ?? e.email;
  const audit = (type, detail) =>
    db.query("INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail) VALUES (NULL, $1, $2, $3::jsonb)", [
      school.id, type, JSON.stringify({ userId, role: e.role, loginId: e.login_id ?? null, via: "demo-logins.mjs", ...detail }),
    ]);
  if (stepCode === "remove") {
    const gone = await db.query("DELETE FROM public.mfa_demo_codes WHERE user_id = $1 RETURNING user_id", [userId]);
    if (gone.rowCount === 0) return "no demo step code to remove";
    await audit("demo.step_code.removed", {});
    return "demo step code removed (a real authenticator is needed again)";
  }
  const asked = (await db.query("SELECT required FROM public.auth_mfa_state(NULL::uuid, $1::uuid, ARRAY[]::text[])", [userId])).rows[0];
  if (!asked?.required) return "two-step sign-in is not asked of this account, so no step code was set";
  const reach = (
    await db.query(
      `SELECT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id = $1) AS platform,
              EXISTS (SELECT 1 FROM public.school_memberships WHERE user_id = $1 AND tenant_id <> $2 AND archived_at IS NULL) AS other_school,
              EXISTS (SELECT 1 FROM public.organization_memberships o JOIN public.tenants t ON t.organization_id = o.organization_id
                       WHERE o.user_id = $1 AND t.id <> $2) AS other_org_school`,
      [userId, school.id],
    )
  ).rows[0];
  if (reach.platform || reach.other_school || reach.other_org_school) {
    throw new Refused(
      `${key}: this account reaches more than the school "${slug}" (` +
        `${[reach.platform && "a platform role", reach.other_school && "a membership of another school", reach.other_org_school && "an organization that has another school"].filter(Boolean).join(", ")}), ` +
        "so it will not be given a step code that everybody knows",
    );
  }
  await db.query(
    `INSERT INTO public.mfa_demo_codes (user_id, code_hash)
     VALUES ($1::uuid, encode(sha256(convert_to('figbloom-demo-step:' || $2::text || ':' || $3::text, 'UTF8')), 'hex'))
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, created_at = now()`,
    [userId, userId, stepCode],
  );
  await audit("demo.step_code.set", {});
  stepSet += 1;
  return "demo step code set (the sign-in asks for it instead of an authenticator app)";
}

/** An account this entry describes, if one exists; refuses when the id or address belongs to somebody else. */
async function findExisting(db, school, e) {
  let found;
  if (e.role === "org_admin") {
    found = (
      await db.query(
        `SELECT u.id AS user_id, u.status, u.full_name, EXISTS (SELECT 1 FROM public.organization_memberships o WHERE o.user_id = u.id AND o.organization_id = $2) AS fits
           FROM public.users u WHERE lower(u.email) = $1`,
        [e.email, school.organization_id],
      )
    ).rows[0];
  } else if (e.login_id) {
    found = (
      await db.query(
        `SELECT m.user_id, u.status, u.full_name, (m.role = $3) AS fits
           FROM public.school_memberships m JOIN public.users u ON u.id = m.user_id
          WHERE m.tenant_id = $1 AND lower(m.login_id) = lower($2) AND m.archived_at IS NULL`,
        [school.id, e.login_id, e.role],
      )
    ).rows[0];
  }
  if (!found && e.email) {
    const byMail = (
      await db.query(
        `SELECT u.id AS user_id, u.status, u.full_name,
                EXISTS (SELECT 1 FROM public.school_memberships m WHERE m.user_id = u.id AND m.tenant_id = $2 AND m.role = $3 AND m.archived_at IS NULL) AS fits
           FROM public.users u WHERE lower(u.email) = $1`,
        [e.email, school.id, e.role],
      )
    ).rows[0];
    found = byMail;
  }
  if (!found) return null;
  const same = found.full_name.trim().toLowerCase() === e.name.trim().toLowerCase();
  if (!found.fits || !same) {
    throw new Refused(`${e.login_id ?? e.email} already belongs to somebody else (this task only creates new accounts and never takes one over)`);
  }
  return found;
}

async function linkOrganization(db, school, user) {
  await db.query("INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')", [user, school.organization_id]);
  return "owner of the school's organization";
}

async function linkSchool(db, school, e, user) {
  await db.query("INSERT INTO public.school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)", [
    user, school.id, e.role, e.login_id ?? null,
  ]);
  if (STAFF_ROLES.includes(e.role)) {
    const staff = await matchOne(
      db, "a staff record", e,
      `SELECT id FROM public.staff_members WHERE tenant_id = $1 AND lower(btrim(full_name)) = lower(btrim($2))
          AND active IS TRUE AND archived_at IS NULL AND user_id IS NULL`,
      [school.id, e.name],
    );
    let note;
    if (staff) {
      await db.query("UPDATE public.staff_members SET user_id = $2, updated_at = now() WHERE id = $1", [staff, user]);
      note = "linked to the existing staff record";
    } else {
      await db.query(
        "INSERT INTO public.staff_members (tenant_id, full_name, staff_title, classification, email, user_id) VALUES ($1, $2, $3, $4, $5, $6)",
        [school.id, e.name, e.title ?? null, e.role, e.email ?? null, user],
      );
      note = "no staff record of that name, so one was created";
    }
    if (e.areas.length > 0) {
      for (const area of e.areas) {
        await db.query("INSERT INTO public.staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [school.id, user, area]);
      }
      note += `; areas: ${e.areas.join(", ")}`;
    }
    return note;
  }
  if (e.role === "parent") {
    const guardian = await matchOne(
      db, "a guardian", e,
      "SELECT id FROM public.guardians WHERE tenant_id = $1 AND lower(btrim(full_name)) = lower(btrim($2))",
      [school.id, e.name],
    );
    if (!guardian) throw new Refused(`${e.login_id}: no guardian named "${e.name}" in "${slug}"`);
    const child = (
      await db.query(
        `SELECT g.learner_id FROM public.guardian_links g JOIN public.learners l ON l.id = g.learner_id AND l.tenant_id = g.tenant_id
          WHERE g.guardian_id = $1 AND g.tenant_id = $2 AND l.archived_at IS NULL ORDER BY g.created_at LIMIT 1`,
        [guardian, school.id],
      )
    ).rows[0];
    if (!child) throw new Refused(`${e.login_id}: the guardian "${e.name}" is not linked to a learner yet`);
    // guardian_accounts needs the invitation it came from: record one, already accepted, so the audit trail is complete.
    const invitation = (
      await db.query(
        `INSERT INTO public.guardian_invitations
           (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, delivery_status,
            contact_verification, expires_at, accepted_at, accepted_by)
         VALUES ($1, $2, $3, 'email', 'operator:demo-logins', $4, 'accepted', 'not_configured', 'delivered_token',
                 now() + interval '1 day', now(), $5) RETURNING id`,
        [school.id, guardian, child.learner_id, createHash("sha256").update(randomBytes(32)).digest("hex"), user],
      )
    ).rows[0].id;
    await db.query("INSERT INTO public.guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)", [
      school.id, guardian, user, invitation,
    ]);
    return "linked to the existing guardian";
  }
  // student
  const learner = await matchOne(
    db, "a learner without a login", e,
    `SELECT l.id FROM public.learners l
      WHERE l.tenant_id = $1 AND lower(btrim(l.full_name)) = lower(btrim($2)) AND l.active IS TRUE AND l.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.learner_accounts a WHERE a.learner_id = l.id AND a.revoked_at IS NULL)`,
    [school.id, e.name],
  );
  if (!learner) throw new Refused(`${e.login_id}: no learner named "${e.name}" without a login in "${slug}"`);
  await db.query("INSERT INTO public.learner_accounts (tenant_id, learner_id, user_id) VALUES ($1, $2, $3)", [school.id, learner, user]);
  return "linked to the existing learner";
}

/** Exactly one row's id, or null for none; two or more is refused (never guess which person is meant). */
async function matchOne(db, what, e, sql, params) {
  const rows = (await db.query(sql, params)).rows;
  if (rows.length > 1) throw new Refused(`${e.login_id ?? e.email}: more than one ${what} is named "${e.name}"; rename one first`);
  return rows[0]?.id ?? null;
}

async function issueToken(db, userId, email) {
  const token = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  await db.query(
    "INSERT INTO public.account_tokens (kind, token_hash, user_id, email, created_by, expires_at) VALUES ('password_reset', $1, $2, $3, NULL, now() + interval '30 minutes')",
    [hash, userId, email],
  );
  return token;
}

function parseEntries(raw) {
  let list;
  try {
    list = JSON.parse(raw ?? "");
  } catch {
    return refuse("DEMO_LOGINS must be a JSON array of logins");
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_ENTRIES) refuse(`DEMO_LOGINS must hold 1-${MAX_ENTRIES} logins`);
  const seenIds = new Set();
  const seenMail = new Set();
  return list.map((item, i) => {
    const raw = item;
    const at = `DEMO_LOGINS[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse(`${at} must be an object`);
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (name.length < 1 || name.length > 120) refuse(`${at}.name must be the person's exact full name (1-120 characters)`);
    if (!ROLES.includes(raw.role)) refuse(`${at}.role must be one of ${ROLES.join(", ")}`);
    const email = raw.email === undefined ? undefined : String(raw.email).trim().toLowerCase();
    if (email !== undefined && (!EMAIL.test(email) || email.length > 254)) refuse(`${at}.email is not a valid e-mail address`);
    if (raw.role === "org_admin" && !email) refuse(`${at}: an org_admin signs in by e-mail, so it needs an e-mail`);
    if (raw.role !== "org_admin" && raw.role !== "school_admin" && email) refuse(`${at}: only an org_admin or a school_admin takes an e-mail; the others sign in by login id`);
    const loginId = raw.login_id === undefined ? undefined : String(raw.login_id).trim().toUpperCase();
    if (raw.role === "org_admin" && loginId) refuse(`${at}: an org_admin has no login id`);
    if (raw.role !== "org_admin" && raw.role !== "school_admin" && !loginId) refuse(`${at}.login_id is required for a ${raw.role} (like TC-0001)`);
    if (raw.role === "school_admin" && !loginId && !email) refuse(`${at}: a school_admin needs a login id or an e-mail`);
    if (loginId !== undefined && !LOGIN_ID.test(loginId)) refuse(`${at}.login_id must be two capital letters, a dash and four digits (like TC-0001)`);
    const areas = raw.areas === undefined ? [] : raw.areas;
    if (!Array.isArray(areas) || areas.some((a) => !AREAS.includes(a))) refuse(`${at}.areas must list admin areas from: ${AREAS.join(", ")}`);
    if (areas.length > 0 && !["teacher", "staff"].includes(raw.role)) refuse(`${at}: only a teacher or staff member takes areas`);
    const title = raw.title === undefined ? undefined : String(raw.title).trim();
    if (title !== undefined && (title.length < 1 || title.length > 120)) refuse(`${at}.title must be 1-120 characters`);
    if (loginId) {
      if (seenIds.has(loginId)) refuse(`${at}: the login id ${loginId} is listed twice`);
      seenIds.add(loginId);
    }
    if (email) {
      if (seenMail.has(email)) refuse(`${at}: the e-mail ${email} is listed twice`);
      seenMail.add(email);
    }
    return { name, role: raw.role, email, login_id: loginId, areas: [...new Set(areas)], title };
  });
}

function refuse(message) {
  console.error(`demo-logins refused: ${message}`);
  process.exit(2);
}
