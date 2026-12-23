# Bulk invitations and "who has not signed in yet" (migration 150)

Written 2026-12-06. API half only. Code: `src/modules/account/bulkInvitations.ts`, `src/http/routes/bulkInvitations.ts`,
migration `150_bulk_invitations.sql`. Tests: `test/bulkInvitations.test.ts` (negative first). The web half is a separate task
(last section).

## The problem

At the cutover to the API every person is invited again, because Supabase passwords (bcrypt) cannot move: staff, guardians
with an e-mail, and learners (office-made `ST-0001` logins). Before this change each was one call per person. Staff and
guardian invitations last 72 hours, so a school of hundreds of families cannot be invited in one go and left: the send has to
be staged, with a way to send again to the people who did not accept, and the office needs to see who has not signed in.

## Decision: bulk routes, built on the single-person code

A web loop (one call per person) was the other option. A bulk route wins if it can reuse the exact single-person rules, and it
can, with one obstacle: a `Tx` refuses `SAVEPOINT` (AD-3), so a route that makes 25 invitations in one transaction cannot say
"this one was already invited" and carry on, because the first expected refusal (a unique violation) aborts the whole
transaction. A web loop avoids that but costs one request, one session lookup and one rate-limit hit per person, and gives
no single place to pace the e-mail or to audit a batch.

So the loop runs in the database. Migration 150 adds wrappers that call the existing definers once per person, each inside a
plpgsql subtransaction (`BEGIN ... EXCEPTION ... END`):

| New function | Kind | Calls, per person |
|---|---|---|
| `account_bulk_invite_staff(tenant, items, resend, expires)` | DEFINER | `account_create_invitation` (and `account_revoke_invitation` for a re-send) |
| `guardian_bulk_invite(tenant, items, resend, expires)` | DEFINER | `guardian_create_invitation` |
| `student_account_create_many(tenant, items)` | INVOKER | `student_account_create` |
| `invitation_people(tenant, kind)` | DEFINER, read | none (reads owner-only `account_tokens`, `guardian_accounts`, `learner_accounts`, `sessions`) |

Every person therefore still has their own invitation row, token hash and audit event (`account.invitation.created`,
`guardian.invitation.created`, `student.account.created`), made by the same code as the single route. The wrappers add only
what a loop needs: the "already" checks that turn an expected refusal into a result, the guardian row lock (two bulk runs over
one guardian cannot interleave the check and the new invitation), and no new table, column, table grant or permission.

## Routes (all under `/v1/tenants/{tenantId}`)

| Route | Permission | Cap |
|---|---|---|
| `POST /bulk-invitations/staff` `{staff_ids, mode?}` | `identity.accounts.manage` | 25 |
| `POST /bulk-invitations/guardians` `{guardians: [{guardian_id, learner_id?}], mode?}` | `identity.accounts.manage` | 25 |
| `POST /bulk-student-accounts` `{learner_ids}` | `resource.learner.write` | 50 |
| `GET /sign-in-status/staff`, `/guardians`, `/learners` `?state=&limit=&cursor=` | the above plus the directory read of that kind (`resource.staff.read`, `resource.guardian.read`, `resource.learner.read`) | page 200 |

**Who is named.** The body names records (`staff_ids`, `guardian_id`, `learner_id`), never e-mail addresses. The role is the
staff record's classification and the address is the record's e-mail, so a bulk invite cannot invite an address that is not in
the school's directory (a new hire is the single route). The "who has not signed in yet" read returns exactly the ids these
routes take.

**Cap per request.** Staff and guardian: 25, because each message is sent after the commit with a pause of 550 ms
(25 x 0.55 s = about 14 s, inside the 30 s request limit). Learners: 50, because each login is an Argon2id hash (about 45 ms,
about 2.3 s for 50) and the body limit is 64 KiB. The cap is also the unit of "staged": the web sends the next 25 when the
last answered.

**Duplicates in a request** are a 400 (each person once), so a result's `person_id` is unambiguous.

## What each person gets (the answer)

HTTP 200 with `{counts, results}`; one result per person in request order, `{person_id, outcome, reason?, ...}`. `person_id` is
the id the caller sent, so nothing about anyone else is echoed: no name, e-mail or phone, ever.

| `outcome` | Meaning |
|---|---|
| `created` | A new invitation (or login) was made. Carries `invitation {id, expires_at, delivery, token?}` or `login_id` + `one_time_password` |
| `already_invited` | A live (open, unexpired) invitation exists. Mode `invite` leaves it alone |
| `already_has_account` | Staff: a live membership of this school under the record's e-mail, or the record is linked to a user. Guardian: a live account link. Learner: a live login |
| `not_invited` | Mode `resend` only: nothing to send again (never invited, or revoked) |
| `refused` + `reason` | `administrator_role` (a school-administrator record: the platform invites those and it needs re-authentication), `no_email`, `no_relationship` (a guardian with no active learner), `archived`, `invalid`, `logins_exhausted` (the 9,999 limit) |
| `not_found` | Not an active person of this school (another school's id looks the same) |

**The 9,999-login limit.** `student_account_create` raises 54000 when `ST-9999` is taken (login ids are never reused, so
re-issued logins count). The wrapper turns it into `refused / logins_exhausted` for each remaining learner, so a batch that
crosses the limit creates the logins that fit and reports the rest by name of id. Nothing is rolled back.

**Who may bulk-create learner logins:** exactly who may create one: `resource.learner.write`, and the database refuses anyone
who is not a school administrator, a super administrator, or a teacher/staff member holding the People area
(`student_account_actor_may_manage`; organisation administrators are refused). A refused caller gets 403 and nothing is made.

## Idempotency

Re-running the same list changes nothing: each person's own rule answers `already_invited` / `already_has_account`, so there
is no second invitation row, no second token and no second e-mail. This is proved by tests (create, run again, count rows).

There is **no `Idempotency-Key` replay** on these routes, and that is deliberate:
- The existing mechanism (`runIdempotent`) replays one resource by reference and stores no body. A batch has no single
  resource, and a table to hold batch results would store a per-person record beside the invitation tables for no gain the
  per-person rules do not already give.
- A learner login batch could not replay anyway: the answer holds the one-time passwords, which are never stored (the single
  route has no replay for the same reason).
- What a lost answer costs: for staff and guardians nothing is lost, because a retry reports `already_invited` for those that
  went through and the status read shows who is invited. If their e-mail failed, `mode: resend` fixes it. For learners the
  passwords of the lost answer are gone: the office resets each login (`POST .../student-account/reset-password`, which needs
  a recently confirmed password). Keep the batch small (it is) and show or print the slip before the next batch.

## The rate limit (documented new buckets, `RATE-LIMIT-POLICY.md`)

Cost = people in the request, spent before any work and after authorisation (an unauthorised caller spends nothing). Two
buckets per kind, school then platform, using the existing `consume_rate_token`; a 429 carries `Retry-After`, and a refusal
rolls the school's spend back with the transaction.

| Bucket | Capacity | Sustained | Why |
|---|---|---|---|
| `bulk_email:tenant:<id>` | 50 | 30 a minute (0.5 a second) | A school's staged send; 600 families = about 20 minutes |
| `bulk_email:platform` | 120 | 90 a minute (1.5 a second) | Resend's default limit is 2 requests a second for the whole account, and at the cutover every school sends at once |
| `bulk_logins:tenant:<id>` | 200 | 120 a minute | A school's learners: 1,200 learners = 10 minutes |
| `bulk_logins:platform` | 300 | 300 a minute (5 a second) | Argon2id (about 45 ms) shares the 4 libuv threads with every sign-in: 5 a second is about 22% of one thread |

The numbers are constants in `bulkInvitations.ts`, not environment settings: changing them is a one-line change that a
reviewer sees. They are a judgement, not a measurement: the platform e-mail number must be checked against the Resend plan.

## E-mail volume and pace

Resend's default is 2 requests a second per account (to be confirmed against the plan in use) and every plan has a daily or
monthly quota the API cannot see. This API has a worker with a job queue, but a queued e-mail would have to hold the clear
token in the job row (the invitation tables store only a hash), which is a worse secret-handling rule than anything today.
So the e-mails go out in the request, after the commit, one at a time with a 550 ms pause, and the buckets above are the
staging: a school cannot send faster than the platform bucket allows, whatever the web does.

- `delivery: sent`: the provider accepted it; the token is not returned.
- `delivery: failed`: the provider refused or timed out. The invitation exists (and shows as `invited`); its token is **not**
  returned (a response with 25 live tokens is only acceptable when e-mail is off). The office sends again with
  `mode: resend`. Guardian delivery is also stored on the invitation (`delivery_status`) and shown by the status read, so
  the "failed" ones can be listed after the page is closed. A staff invitation has no delivery column: its failure is in the
  answer only (a limit of the existing table, finding bulk-1).
- `delivery: not_configured`: e-mail is off in this deployment (local, test). The token is returned once per person, exactly
  as the single routes do.

A guardian e-mail (new text, `accountEmail` kind `guardian_invitation`, used only when an address is given) says the school
invited them and that they will be asked to type this e-mail address back and confirm they are the learner's parent or
guardian. It has no person, learner or school name. The link is the same `/accept-invite?token=` the staff link uses, and the
web page already tells a guardian code from a staff token by the guardian preview. The single guardian route sends no
address, so it is unchanged (it still hands over a code).

## Re-send and expiry

`mode: resend` is "invite again": a new token, the old one void.
- **Staff:** if the old invitation is still open it is revoked first (`account.invitation.revoked`), then a new one is made
  (`account.invitation.created`), both in the person's subtransaction, so a failure leaves the old one. If it is past its time,
  `account_create_invitation` retires it as it does today. 72 hours from the new send.
- **Guardian:** `guardian_create_invitation` supersedes any open invitation (its link stops working), expired ones are closed.
- **Learner:** there is no token. A learner who has never signed in and lost the slip is reset one at a time (a bulk reset is
  not built: it needs the same recent-password rule and is a finding, bulk-2).
- Re-send applies only to a person invited and not accepted (`invited` or `expired`); anyone else is `not_invited` (never
  invited or revoked) or `already_has_account`. The status read gives the ids: `GET /sign-in-status/<kind>?state=expired`.
- Expiry stays 72 hours (the table allows 14 days). Staging the send, not lengthening the link, is the answer to "hundreds of
  families", so a link that arrives days late is not live.

## "Who has not signed in yet"

`invitation_people(tenant, kind)` (one row per active person) behind `GET /sign-in-status/{staff,guardians,learners}`:

| Field | Staff | Guardians | Learners |
|---|---|---|---|
| `id` | staff record | guardian record | learner |
| `state` `accepted` | live membership under the record's e-mail, or the record is linked | a live account link | has signed in |
| `invited` / `expired` | newest unused, unrevoked invitation for that e-mail, open / past its time | newest invitation pending and open / pending past its time or expired | a login that has never signed in (`invited`) |
| `not_invited` | none | none, or revoked | no live login |
| `has_email` | the record has an address | the record has an address | null |
| `learner_id` | null | the relationship an invitation would use | null |
| `last_sign_in_at` | newest session of the account | same | same |

`counts` cover the whole school (total, each state, `signed_in`) whatever the filter or page. `state` filters, and
`not_signed_in` means everyone who is not accepted-and-signed-in (the list to chase). Paged by the standard keyset envelope,
ordered by person id (the client sorts by name).

**What "signed in" means.** The API keeps no `last_login_at`; the newest session ever started by the account is the
evidence (the student status read already uses it). Sessions are not pruned by anything in the API today, so a person who has
ever signed in shows a date. If sessions are ever pruned, `signed_in` would under-count.

**No new PII.** The read returns the directory name (a read the caller already has), an opaque id, a state, timestamps and
the guardian delivery status. No e-mail, phone, token, admission number or password.

## Permissions

No new right. The invite routes use `identity.accounts.manage` and the learner route `resource.learner.write`, as the single
routes do, and the database re-checks the actor in each function (school administrator or super administrator for
invitations; the school office for learner logins). A status read needs the same right plus the directory read of that kind,
so it never returns a name the caller could not read in the directory.

## Audit

Each person keeps their own event (above). Besides, each batch writes **one** `account.invitations.bulk` event, in the same
transaction as the invitations, with `{kind, mode, requested, created, already_invited, already_has_account, not_invited,
refused, not_found}`: counts only, no person, address, token or password. It is classified `access` in the school's audit
log. The brief asked for "one event per batch"; because the exact single-person path is reused, the per-person events remain
too (finding bulk-3, an owner choice: suppressing them would need copies of the three definers).

## What is not done (findings)

- **bulk-1.** A staff invitation records no delivery status, so a failed e-mail is visible only in the answer.
- **bulk-2.** No bulk reset of learner passwords (single reset exists; needs a recently confirmed password).
- **bulk-3.** Per-person audit events remain besides the batch event (reuse over suppression).
- **bulk-4.** Guardians known only by phone ARE now invited in bulk by text (`POST .../bulk-invitations/guardians-phone`,
  migration 202, `docs/SMS.md`): one `sendSms` call texts every link; a guardian whose text went gets `invitation.delivery`
  `sms_sent` and a masked `phone_hint` and **no code** (the texted link proves the phone is theirs, and the parent makes an
  account with the school code, a `PT-` login ID and a password). Every other created guardian keeps `manual_sms_code`, the
  one-time `token` and an `sms_reason` (`not_configured`, `refused_limit`, `invalid_number`, `failed`); that code still needs a
  signed-in person. `texted` (top level) counts the texts that went; the batch audit event gains `texted`. An invitation text is
  2 text segments, so a school's 1,000 texts a month is about 500 invitations. The status read still lists phone-only guardians
  (`has_email: false`).
- **bulk-5.** Real Resend delivery of the new guardian e-mail was not tried (no key may be used here); the text and link are
  covered by unit tests with a fake `fetch`.
- **bulk-6.** The platform e-mail bucket (1.5 a second) assumes Resend's default 2 a second. A higher plan allows a higher
  number; a lower daily quota (a free plan is far below a school's families) would stop the cutover at the provider.

## What the web half needs (so a later agent can build it)

- Shared functions (`packages/shared/src/api/invitationsApi.ts` or a new `bulkInvitationsApi.ts`): `apiBulkInviteStaff`,
  `apiBulkInviteGuardians`, `apiBulkCreateStudentAccounts`, `apiSignInStatus(kind, state?, cursor?)`, all through
  `apiClient()` with the generated types (`bulkInviteStaff`, `bulkInviteGuardians`, `bulkCreateStudentAccounts`,
  `getStaffSignInStatus`, `getGuardianSignInStatus`, `getLearnerSignInStatus`). Chunk 25 / 25 / 50, one chunk at a time; on a
  429 wait `Retry-After` and send the same chunk again (the rule makes that safe); never use `settlePool` concurrency here:
  the limits count people.
- Screen: a "Sign-in invitations" page (People area, for a school administrator) with three tabs, the counts, the
  `not_signed_in` list with a name filter, "Invite everyone not invited", "Send again" for `expired` (and `invited` older than
  a day), a progress bar over the chunks and a result table by `outcome` / `reason` in plain words.
- Learner slip: collect `login_id` + `one_time_password` from every `created` result into a printable table (name from the
  roster the page already holds, matched by `person_id`); print before the next chunk; say the passwords cannot be shown again.
