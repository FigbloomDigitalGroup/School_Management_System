# The school's payment details (W2.20, API half)

Covers the capability flags `Parent.schoolPaymentDetails` and the school-profile half of `Setup.feeSetup` (`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W2.20). API only, additive (no
existing route, request or response loses or renames anything); the web half is a separate PR and nothing on the web changes with this one.
Migration `142_school_payment_details.sql` adds four columns to `school_profiles` and one column-level grant; no table, policy, function or
trigger (141 is reserved for another branch).

**Update (migration `181_school_payment_paybill_account.sql`):** a fifth column, `payment_paybill_account`, the account number that goes with
the paybill (paying a paybill by hand takes two numbers). Additive again: one column, two named `CHECK`s and one column-level `UPDATE` grant;
nothing from 142 is renamed or changed. Everything below says "the four" where 142 wrote it; read it as five where it names the payment
fields as a group, and see "The paybill's account number" for the rules of the new one.

## What it answers

> This is how a school *tells* parents where to pay by hand. A school's own M-Pesa (Daraja) connection, which sends the payment prompt to a
> parent's phone, is separate and has its own paybill and secrets: see `MPESA-SCHOOL-CONNECTION.md`.

A parent, a learner and the bursar cannot see how to pay the school: the M-Pesa paybill, the till, the bank details and a note ("quote the
admission number"). A school administrator now sets them once on the school profile, and every member who may read the school reads them.

## Model

Four optional columns on `school_profiles` (the school's own 1:1 profile row, 016). Every one is `NULL` until someone sets it; nothing is
invented for a school that has not.

| Column | Value | Constraint (`school_profiles_payment_*_chk`) |
| --- | --- | --- |
| `payment_paybill` | the school's M-Pesa paybill number | `NULL` or `^[0-9]{5,7}$` |
| `payment_paybill_account` (181) | the account number to give with the paybill | `NULL` or 1 to 40 characters, no leading or trailing space (`school_profiles_payment_paybill_account_chk`), and only when `payment_paybill` is set (`..._needs_paybill_chk`) |
| `payment_till` | the school's M-Pesa till number | `NULL` or `^[0-9]{5,7}$` |
| `payment_bank_details` | bank, branch, account, as the school wrote them (may run over a few lines) | `NULL` or 1 to 500 characters, no leading or trailing space (`= btrim(...)`) |
| `payment_notes` | a note for payers | `NULL` or 1 to 500 characters, no leading or trailing space |

Row security is unchanged (`school_profiles_tenant` and `school_profiles_owner`, 016, force row security on every row whatever its columns).
Reads are covered by the table-level `SELECT` grant. The write is a **column-level `UPDATE` grant on exactly the four new columns**: the
table-level `UPDATE` was revoked in 027, so a column no grant names (`logo_object_key`, `tenant_id`) cannot be changed by the runtime role.
`test/grants.matrix.test.ts` pins the list.

## Endpoints

| Route | Gate | What changes |
| --- | --- | --- |
| `GET /v1/tenants/{tenantId}/school-profile` | `resource.school_profile.read` (unchanged) | `schoolProfile` adds `payment_paybill`, `payment_till`, `payment_bank_details`, `payment_notes` (each string or `null`) |
| `PATCH /v1/tenants/{tenantId}/school-profile` | `resource.school_profile.write` (unchanged), a full school administrator for the four, and a recent sign-in | the body accepts the four, each string or `null` to clear; the response is the whole profile |
| `GET /v1/tenants/{tenantId}` | `tenant.read` (unchanged) | the tenant record adds `paymentPaybill`, `paymentTill`, `paymentBankDetails`, `paymentNotes` (each string or `null`), camel case as `institutionType` beside it |

Since 181 each of the three also carries the account number: `payment_paybill_account` on the school profile (read and `PATCH`) and
`paymentPaybillAccount` on the tenant record, string or `null` like the others. A client from before 181 sees one more optional key and sends
none; an API from before 181 sends none and the clients read that as no account number.

The web half reads the details from `GET /v1/tenants/{tenantId}` (the one read every role may make) and writes them with `PATCH
.../school-profile` (snake case, as every other field of that body).

## Validation

- Paybill and till: exactly 5 to 7 ASCII digits. No spaces, no sign, no letters, no other-script digits, no trailing newline. A leading zero
  is kept (`"00012"`). A JSON number is a 400, not coerced.
- Bank details and notes: trimmed first (all white space, so a value of only spaces, tabs or non-breaking spaces is empty), then 1 to 500
  characters. Line feeds, carriage returns and tabs inside are allowed; every other control character (NUL, bell, delete, ...) is a 400. The
  stored value is the trimmed one.
- `null` clears a value. An unknown key (`payment_account`) is a 400 (the body is strict, as before). The error never echoes the submitted
  value (`parseOrThrow`).
- The record that will be stored is checked again, not only the fields sent, and the database re-checks the digit, length and trim rules
  with `CHECK` constraints (a value that skips the API is refused with `23514`). The control-character rule is the API's alone.

## The paybill's account number (migration 181)

Paying a paybill by hand takes the business number (the paybill) and an account number. Before 181 the school could only write the account in
the free-text note.

- **Shape:** free text, trimmed first, then 1 to 40 characters with **no control character at all** (not even a tab or a line break, unlike the
  bank details and the note). Not digits only, because a paybill's account is often letters and digits (a school's own code, a bank account,
  or the words "Admission number"). The database re-checks the length and the trim rule; the control-character rule is the API's alone, as for
  the bank details.
- **Only beside a paybill:** a request that leaves the school with an account number and no paybill is a 400 (`payment_paybill_account needs a
  payment_paybill`), and the database refuses it too (`23514`). The web form shuts the box while the paybill is empty.
- **It belongs to the paybill it was saved with.** A `PATCH` that **changes or clears** `payment_paybill` and does **not name**
  `payment_paybill_account` clears the account number, so a new paybill is never shown with the old one's account, and an older client that
  does not know the field cannot leave a stale one behind. A request that names it is taken as sent (and refused if no paybill remains). The
  same paybill sent again changes nothing.
- **Who and how:** exactly as the other four: a full school administrator or a platform super administrator, and a recently confirmed
  password for any request that names it, clearing included (`403 reauth_required` otherwise). Everyone who may read the school reads it.
- **Audit:** `finance.payment_details.updated` names the field (`payment_paybill_account`) in `fields` and, when it was cleared (on its own, or
  with the paybill), in `cleared`. Never the value.
- **Supabase build:** not extended. The `set_school_payment_methods` function has no such parameter, the web form shows the box on the API
  build only, and `saveSchoolPaymentMethods` does not send it there.

## Who can read and write

**Write (PATCH):** only a full school administrator (the `school_admin` role) or a platform super administrator. Two gates, the second added
here: `resource.school_profile.write` (held by `school_admin` and the all-areas path only; not delegable to an organisation administrator, not
implied by any admin area, 016/025/027) and `mayAdminister(...)` for any of the four fields, exactly as the school's name and timezone are
gated (P3-AUDIT-002). Today the second gate cannot refuse anyone the first let through; it exists so that the day `school_profile.write`
reaches another role, the payment details do not go with it. The test grants the permission to the teacher role for one test to prove the
gate holds. A refusal is a 403 and a `rbac.permission.denied` event (`detail.permission = school.payment_details.write`).

**Recent sign-in:** any request that names a payment field, **including clearing one**, needs a password confirmed in the last 300 seconds
(`assertRecentAuth`, the same window as the school's name and timezone): `403 reauth_required` otherwise, `POST /v1/auth/reauth`. It is
checked after authorization, so a caller who may not write learns nothing about freshness, and before anything is written, so a mixed request
(`county` and `payment_paybill`) on a stale session applies nothing. Ordinary profile fields stay ungated, as before.

**Read:** the details are the school's public instruction for paying, not a secret, so they follow `tenant.read` on `GET /v1/tenants/{id}`.
`tenant.read` is held by **every school member role** (migration 001): `school_admin`, `teacher`, `staff` (so the bursar, who is staff with the
Fees area), `parent`, `student` and `driver`, plus a platform super administrator. An organisation administrator holds it only through an
explicit, active delegation (`tenant.read` is delegable, 025). So a parent, a learner and the bursar read them, and so does a teacher, a driver
and any other staff member. Nobody outside the school reads them: no token is a 401, another school's member is refused, and the path and the
`X-Tenant-Id` header must name the same school. No permission was added or widened. `GET .../school-profile` keeps its own gate
(`resource.school_profile.read`: administrators, and People-area staff read-only); a parent, a learner and a driver do not get the profile.

## Audit

A change writes **`finance.payment_details.updated`** in the same transaction, only when a value actually changed (a re-send of the same
values, or an ordinary-field change, writes none). `detail` is `{ fields: [...names that changed], cleared: [...names set to null] }`. **It
never carries a number, a bank detail or a note**: the convention of `directory.school_profile.updated` (field names only) is followed, and
the test searches every event the change wrote for the values. The existing `directory.school_profile.updated` event is still written for
the PATCH, with the field names the request carried.

The school's audit log (migration 106) classifies it as **`financial`** by its `^finance\.` rule (no migration change), worded "Payment details
updated". `test/fixtures/schoolAuditClassification.json` pins it. The actor and time are what a school sees; the field names are in
`security_audit_events.detail` for an operator.

## Decisions and defaults (owner may change)

1. **Administrator-only write.** The bursar cannot set the details, though the bursar reads them. Where parents are told to send the school's
   money is a fraud lever, so the default is the narrowest. Widening it is a new permission (for example `resource.finance.administer` or a
   new `resource.payment_details.write`), not a change to this one.
2. **Recent sign-in on every write**, clearing included.
3. **Everyone who reads the school reads the details**, teachers and drivers too, not only parents, learners and the bursar. The alternative
   (a new permission held by those three) would add a role-specific read for something the school prints on every invoice and notice.
4. **Audit shows no values**, as the profile event does. If the owner wants to see "from, to", that is a small change to the event's detail,
   at the cost of putting an account number in a log.
5. **Digits only for paybill and till, 5 to 7 long**, as asked. A paybill with letters or a longer till is not accepted; so a school with an
   unusual number cannot set it until the owner says.
6. **Free text may not carry control characters** other than tab and line breaks (a NUL would otherwise be a 500).
7. **The account number is free text of 1 to 40 characters, not digits** (181; the owner did not give a format). A school that tells every
   family to quote the child's admission number leaves it empty and says so in the note, or writes "Admission number" in it. If the owner
   wants a stricter shape (digits only, or a shorter limit), it is one constant in the API, one in the web client and one CHECK in a new
   migration.

## Found, not fixed

- `src/modules/finance/invoicePdf.ts` already joins `school_profiles` for the invoice header; it does not print the paybill, till or bank
  details. Putting them on the invoice and the fee statement is a follow-up (finance owns that PDF).
- `GET /v1/org/schools` and the public school lookup are untouched: they do not carry the details, and an organisation administrator without a
  delegation does not read them.

## Not built

- Any web change (the capability flag, the settings form, the parent and learner fee pages).
- A `POST` of its own (there is none, as for the rest of the profile: the row is made on demand by the first PATCH).
- Per-term or per-fee-item payment instructions, several paybills, an M-Pesa account-name field.
