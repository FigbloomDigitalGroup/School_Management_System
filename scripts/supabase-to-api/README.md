# Supabase to apps/api: copy a school's records

A one-off tool that copies schools from the Supabase system into the new API (`apps/api`). It reads Supabase
directly (read only) and writes to the API **over its HTTP endpoints, never SQL**, so the API's tenant,
permission and audit rules apply to every record.

It handles real people, children among them. Everything it writes (the snapshot, the ledger, the reports, the
invitation tokens) goes in folders you choose **outside this repository**; both scripts refuse a folder inside it.

## What it does, in two steps

```
# 1. Read. SOURCE_DATABASE_URL should be a READ-ONLY role on the Supabase database.
SOURCE_DATABASE_URL=postgresql://... node scripts/supabase-to-api/extract.mjs --out <snapshot dir> [--school <slug>]...

# 2a. Plan. Sends nothing. Prints what would be created and every record the API would refuse, with the reason.
node scripts/supabase-to-api/load.mjs --snapshot <snapshot dir> --state <state dir> [--overrides fixes.json] [--school <slug>]...

# 2b. Apply. API_BASE_URL, API_EMAIL, API_PASSWORD are a platform super administrator; add API_TOTP_SECRET
#     if the API enforces two-step sign-in (it always does in staging and production).
node scripts/supabase-to-api/load.mjs ... --apply [--adopt <slug>=<tenant id>]... [--allow-remote]
```

`--apply` against anything but this machine needs `--allow-remote`. Use one `--state` folder per target API: a
ledger belongs to one API and the script refuses to reuse it for another.

Order inside a school: the school (platform endpoint), its profile fields, academic years and terms, staff,
classes, class teachers, subjects, teaching assignments, learners, class placements, guardians and their links,
**attendance** (the school's attendance settings, the morning registers, the afternoon registers, early
sign-outs), and **last** the archiving (an archived learner can no longer be placed, linked or marked, and an
archived staff member can no longer be made a class teacher or given a subject). A staff member whose class or
subject links are not all in yet is **not archived** that run, and neither is a learner whose attendance is not
all in; run again and they are archived once it is.

`extract.mjs` reads the attendance registers a page at a time (`--page-size`, default 5000) and writes them as JSON
lines (`attendance.jsonl`, `attendance_afternoon.jsonl`), sorted by school, class and day. The loader walks those
files one class-day at a time, so memory does not grow with the number of marks. A snapshot taken before this
step has no such files; `load.mjs` says so and plans no attendance. A Supabase that has not had the afternoon
register and early sign-out migrations (the demo database, and production until they are released) has no such
tables: the snapshot holds them as empty and `manifest.json` lists them under `tablesAbsentInSource`.

## Safe to stop and run again

- Every created record goes in `<state>/ledger.jsonl`, and every create carries an `Idempotency-Key`
  (`mig:<kind>:<source id>`). A second run changes nothing.
- A lost ledger is survivable for records the API can match by a natural key (years by label, terms by year and
  index, classes by name, learners by admission number): they are adopted, not duplicated.
- Attendance is kept in the ledger **per class and day and session** (`attendance:<session>:<class>:<day>`, with a
  digest of the rows in it), not per mark: the ledger grows with class-days (thousands), not marks (hundreds of
  thousands). A class-day is marked done only when every row in it is in the API. One that is not is sent again in
  full on the next run, which is safe: the register endpoint is an upsert (one row per learner, day and session), each
  request carries `Idempotency-Key: mig:attendance:<session>:<source row id>:<hash of its content>`, and the API
  answers "unchanged" (or replays the first answer) for a row it already holds. A row that changed in Supabase
  since the last run has a new key and is applied if its marked-at time is newer. Without the attendance lines of
  the ledger the registers are sent again and the API keeps one row each (proved on the demo school against a throwaway API: same 212 rows, same content hash).
- The API client waits and tries again on 429 and 503, as long as the `Retry-After` header says (at most 60 s each
  time, six tries), with the same `Idempotency-Key`. The API's token-bucket limits (`RATE-LIMIT-POLICY.md`) cover
  sign-in, password change, sign-up and school lookup; none of them applies to the register endpoint, but the tool
  still backs off if a proxy or a later limit answers 429. Registers are sent four at a time within one class-day
  (`concurrency` in `applySchool`).
- Staff and guardians have no natural key. If the API already holds some and the ledger has no record of making
  them, the run **stops** rather than copy them. Restore the ledger, or clear the school, and run again.
- A school that already exists in the API stops the run with the exact `--adopt` command to copy into it.

## What is carried, and what is not

| Supabase | In the API | Notes |
|---|---|---|
| `tenants`, `organizations` | school, organization, school profile | name, slug, county, country, level, type, MoE number, accent, time zone. Plan, status, seats, AI settings, payment details, role labels: not carried. |
| `terms` | academic year + terms | One year per Supabase `year`; terms need index 1 to 4. |
| `classes` | classes | All placed in the **current** year, because Supabase classes are not tied to a year. |
| `classes.class_teacher_id` | the class teacher | Set in its own step, after staff and classes exist, so a class that is already there still gets one. Blocked (the class is still copied) if that profile is not a staff record being copied. |
| `subjects` | subjects | Code, name, core flag, level and year range. The link to a KICD learning area is not carried. Matched by code (case aside) if the API already holds it. |
| `teaching_assignments` | teaching assignments | A teacher for one subject in one class. The teacher, class and subject must all have been copied: if not, it is **blocked** with the reason. A teacher who has left (archived) keeps their assignments, as in Supabase. |
| `profiles` (not parents or students) | staff directory records | **No login.** Guard and receptionist become `staff` with that title. |
| `students` | learners + class placement | Needs gender (male or female). |
| `guardians` + parent `profiles` | guardians + links | One guardian per parent, linked to each of their learners. No login. |
| `attendance` | morning registers | One per learner and day, with its mark, note and the time it was marked. See "Attendance" below for what is blocked and what the copy shows. |
| `attendance_afternoon` | afternoon registers | The same, and only when the school's own settings take an afternoon register. |
| `attendance_settings` | attendance settings | `afternoon_enabled` and `percentage_mode`, if the school has a row. |
| `early_sign_outs` + `early_sign_out_collectors` | early sign-outs | Only one dated **today** (the day of the copy, in the school's time zone): the API dates a sign-out itself. Earlier ones are blocked. |

Counted in the plan report as "not carried" because the API has nowhere to put them: learner address and map
location, birth certificate and UPI numbers, nationality, religion, previous school, photos, staff alternate
phone and leaving date, school settings, and a subject's KICD learning-area link. Not built yet: finance,
marks (see below).

## Rules the script will not bend

- **A child's gender is never guessed.** The API requires male or female. A learner without one is *blocked*
  until the school supplies it, in an overrides file:
  `{ "learners": { "<admission_no>": { "gender": "female", "date_of_birth": "2011-03-02" } }, "schools": { "<slug>": { "admin_email": "head@school.example" } } }`
- A value the API would refuse (admission number or name starting with `= + - @`, a future date of birth, a
  phone or email in a shape it rejects, a duplicate admission number or class name) is either blocked or left
  out with a warning. The plan report lists each by source id and reason, never by name.
- A subject the API would refuse (a code over 32 or a name over 120 characters, a code another subject already
  uses once case is ignored, a year range outside 1-12 or the level's years, or a minimum above the maximum) is
  blocked, never trimmed or changed. An assignment or class teacher whose teacher, class or subject was not
  copied is blocked with that reason. Reports give the source id and the reason, never a name.
- The first school administrator comes from the school's active `school_admin` profile's email (or the
  override). The API returns that person's invitation token **once**; it is appended to
  `<state>/invitations.jsonl` (secret, never printed). There is no email provider yet, so someone has to deliver
  it. Delete the file afterwards.

## Attendance

### Supabase field -> API field

Morning register: `attendance` -> `POST /v1/tenants/{tenantId}/attendance-registers` with `session: "morning"`.
Afternoon register: `attendance_afternoon` -> the same endpoint with `session: "afternoon"`.

| Supabase | API | Notes |
|---|---|---|
| `student_id` | `learner_id` | The API id of the copied learner. A learner not copied (for example no gender) blocks the row. |
| `class_id` | `class_id` | The API id of the copied class. |
| `term_id` | `term_id` | The API id of the copied term. |
| `taken_on` | `taken_on` | Kept as the same day. |
| `mark` (`present`, `absent`, `late`, `excused`) | `mark` | Same four values. |
| `note` | `note` | Trimmed; empty means none; over 500 characters is left out with a warning. |
| `marked_at` | `marked_at` | Kept: the API accepts it and uses it for its newest-wins rule. Missing or not a timestamp: the API stamps the time of the copy, with a warning. |
| `taken_by` | **not kept** | See below. |
| `created_at`, `id` | **not kept** | The API makes its own. `id` is used only in the idempotency key and in the blocked list. |
| `attendance_settings.afternoon_enabled`, `.percentage_mode` | `PUT /attendance-settings` | Same two fields. |
| `early_sign_outs.student_id` | `learner_id` | |
| `early_sign_outs.reason`, `collected_by_name`, `collected_by_relationship` | same names | |
| `early_sign_outs.signed_out_local` | `signed_out_time` | The wall-clock time at the school. |
| `early_sign_out_collectors.id_number`, `phone`, `authorised_by`, `note` | same names | Supabase's checks and the API's are the same. |

### What the API cannot keep

- **Who marked it.** The API sets `taken_by` to the person who sends the request, which is the platform
  administrator running the copy. Every copied register shows that person, not the teacher who took it.
- **When it was entered.** `created_at` is the time of the copy. (`marked_at` is kept, so the register's own time
  and the newest-wins rule are right.)
- **The audit trail.** The API writes one `attendance.register.upserted` event per register copied, by the copying
  administrator, at the time of the copy.
- **A register from a class the learner has since left.** Supabase keeps only a learner's current class. The API
  takes a register only for a class the learner belongs to, so a register in any other class is blocked.
- **A register from an earlier year.** The tool puts every class in the current year, and the API needs the term to
  be in the class's year, so a register whose term is in another year is blocked.
- **A register dated outside its term.** The API refuses it. (The demo school has 344 of 556 morning
  registers dated outside the term they name: older Supabase had no such check.)
- **A register dated after today** in the school's time zone: refused by the API.
- **An afternoon register when the school's setting is off.** The API refuses a new afternoon row then. The tool
  does not switch the setting on for the school: those rows are blocked, with the reason.
- **An early sign-out from an earlier day.** The API dates a sign-out to the day it is recorded and takes only a time
  of day. The tool never copies one with today's date by mistake: it copies a sign-out dated today only (the
  plan notes the day, and `--apply` checks it again before each send), and blocks the rest.
- **Who recorded a sign-out and when** (`recorded_by`, `recorded_at`), **whether the parent was told**
  (`parent_pushed_at`), **the class and name written on it at the time** (the API writes the learner's current
  ones): the copy shows the copying administrator and the time of the copy.
- **A voided sign-out.** It is blocked: the API records a sign-out as live, and a voided one says nothing about the
  learner leaving.

A blocked row is never sent and never changed. `attendance-blocked.jsonl` in the state folder lists each by source
id and reason (no names), and the plan report gives the counts per reason.


Supabase passwords cannot move: they are bcrypt, and the API verifies only Argon2id and scrypt. Nobody keeps a
password, and the API has no email or SMS delivery. Staff and guardian logins are therefore a separate step
(invitations whose tokens are handed over out of band), not part of this copy. Decide that with the schools.

## Before a real run

1. The API is deployed with a database, HMAC secret, and a platform super administrator (FIG-1870), and that
   administrator has set up two-step sign-in. The script only answers the challenge; the one-time enrolment is
   done by a person, who keeps the secret and recovery codes. A super admin cannot reset their own two-step.
2. A read-only database role on the hosted Supabase project, for `SOURCE_DATABASE_URL`.
3. Rehearse on a throwaway API and database first: run the plan, then `--apply`, then run it again (it must
   change nothing), then compare counts and per-class headcounts with Supabase.

## Before a real run: inventory

`inventory.mjs` is the first thing to run on a real database. It counts rows and writes no names.

```
SOURCE_DATABASE_URL=postgresql://... node scripts/supabase-to-api/inventory.mjs --out <folder outside the repo> [--school <slug>]...
```

- For each school it counts the rows in **every public table that has a `tenant_id`** (the tables are found from
  `information_schema`, not from a list), and a few readiness numbers: learners (active, archived), learners with no
  gender (the tool blocks these) and no date of birth, guardians with no e-mail and no phone, staff, classes,
  terms and years, custom roles (`school_roles`) and staff who hold one.
- A column says whether the tool carries each table: yes, partly or no (the list is `CARRIED` in
  `lib/inventory.mjs` and follows the table above; a table not in it is "no").
- It writes `inventory-<time>.json` and `inventory-<time>.md` to `--out`, which must be outside the repository.
  The report holds school slug, school id and counts, **never** a name, e-mail, phone, admission number or an id of
  a person, and no money.
- Read only, three ways: the connection is opened with `default_transaction_read_only=on` and `BEGIN READ ONLY`;
  every statement is checked to be a plain `SELECT` before it is sent (`guardClient`), and a test fails if any
  other statement gets through; table names are quoted.
- The role should bypass row-level security (or be a read-only superuser role), or the counts may be too low. The
  report warns when it does not.

## Not built, and why

- **Finance** cannot be copied with its history. The API stamps every payment with the time it is entered and
  makes payments immutable; invoices exist only through a term billing run; a payment cannot exceed the balance.
  History can be rebuilt as opening balances, not as a dated ledger. Needs a decision with Ancel and the schools.
- **Marks and exams**: scores can be copied (draft, then publish), but the API sets the mark and publish times
  and has no exam date.
- **Attendance** is copied (see "Attendance" above), except cover for absent teachers (`coverage_assignments`),
  remote days (`remote_days`) and the medical and sick-bay marks (the sick bay files its own attendance mark;
  those marks are in the registers like any other, but the visit itself is not copied).
- A teacher's list of the subjects they can teach (`teacher_subjects`, the API's W2.8 is not built), health,
  transport, chat.

## Tests

`npx vitest run scripts/supabase-to-api`. The mapping, API client, sign-in and loader are covered, and each rule
above was mutation-checked. The attendance tests (`lib/attendance.test.ts`) cover the field mapping, every block
reason, the class-day batching and the refusal of an unsorted file, the ledger per class-day, a changed row being
sent again, replays and "newer on the API" being counted, a 429 with `Retry-After` being waited out and the same
register sent again with the same key, a refused row leaving its class-day open and its learner active, the
settings going in before the afternoon registers, and an early sign-out from today being sent and from another day
not. Mutation-checked: no placement check, `marked_at` dropped from the request, a class-day marked done after a
failed row, an earlier-day sign-out not blocked, the afternoon register not gated on the setting (each made a test
fail, then was put back).
