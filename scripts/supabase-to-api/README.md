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
sign-outs), **homework, learning materials and announcements**, and **last** the archiving (an archived learner can no longer be placed, linked or marked, and an
archived staff member can no longer be made a class teacher or given a subject). A staff member whose class or
subject links are not all in yet is **not archived** that run, and neither is a learner whose attendance is not
all in; run again and they are archived once it is.

`extract.mjs` reads the attendance registers a page at a time (`--page-size`, default 5000) and writes them as JSON
lines (`attendance.jsonl`, `attendance_afternoon.jsonl`), sorted by school, class and day. The loader walks those
files one class-day at a time, so memory does not grow with the number of marks. A snapshot taken before this
step has no such files; `load.mjs` says so and plans no attendance. A Supabase that has not had the afternoon
register and early sign-out migrations (the demo database, and production until they are released) has no such
tables: the snapshot holds them as empty and `manifest.json` lists them under `tablesAbsentInSource`.

`extract.mjs` also reads **homework** (`assignments`), **learning materials** and **announcements** a page at a time
into JSON lines (`assignments.jsonl`, `learning_materials.jsonl`, `announcements.jsonl`, sorted by school, then by when
the row was written (an announcement: when it was sent), then id), and writes `content_counts.json`: per school, how
many hand-in marks, read receipts and attachments have nowhere to go (counts only, no row of those tables is read).
The queries live in `lib/content-extract.mjs` and `lib/extract-queries.mjs`; **every statement `extract.mjs` sends now
goes through the same read-only guard as the inventory** (`guardClient`: a plain SELECT, or one of the four session
statements; a test sends each query through it). Only the columns the copy uses are read: who set a homework item, who
wrote a notice and a material's file name and path are not. A snapshot taken before this step has no such files;
`load.mjs` says so and plans no homework, materials or announcements.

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
- Homework, materials and announcements are kept in the ledger **per record** (`homework:<id>`, `material:<id>`,
  `material-published:<id>`, `announcement:<id>`, `announcement-published:<id>`). A record is copied **once**: an
  edit made in Supabase afterwards is not carried by a later run. Homework, materials and the publish step carry
  `Idempotency-Key: mig:<kind>:<source id>`. **The announcement routes take no Idempotency-Key** (the tool sends it
  and the API ignores it), so for announcements the ledger and the next point are the only protection. A lost ledger:
  the API's own list is read and a planned record is matched to one it already holds **by what it says** (homework: class,
  subject, title, due date, instructions; material: title, description, class, subject, link; announcement: subject,
  text, audience), one for one, and adopted instead of copied again; two identical source rows with one held by the API
  get one adopted and one created. Proved on a throwaway API (see "Tests").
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
| `assignments` | homework items | Class, subject, title, instructions, due date, hand-in method and the parent guide. The term is the one the due date falls in. See "Homework" below. |
| `assignment_submissions` | **not carried** | Who handed in what: the API takes a hand-in mark only from the learner's own login or a parent's. Counted, not copied. |
| `learning_materials` | learning materials | **Links only**, as published or as a draft. An uploaded file is blocked (the API has no file bytes for materials). See "Learning materials". |
| `announcements` | announcements | In-app only, to the whole school, a role, roles, a class or a year; a draft stays a draft. See "Announcements". |
| `announcement_reads`, `attachments` | **not carried** | Read receipts and the files and links on homework and notices. Counted, not copied. |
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


## Homework

`assignments` -> `POST /v1/tenants/{tenantId}/homework-items`, after the classes, subjects and terms are in.

| Supabase | API | Notes |
|---|---|---|
| `class_id`, `subject_id` | `class_id`, `subject_id` | The API ids of the copied class and subject. |
| (none) | `term_id` | **The API files homework under a term; Supabase has none.** It is the copied term whose dates contain the due date. A due date in no copied term (the break between terms) or in two is blocked: no term is guessed. |
| `title` | `title` | Trimmed. |
| `body` | `body` | Kept as written; blank is allowed. |
| `due_on` | `due_on` | Same day. |
| `hand_in` | `hand_in` | `paper`, `in_person`, `upload`. |
| `parent_guide` | `parent_guide` | Tidied as the API tidies it (trimmed, needs de-duplicated). |
| `set_by`, `created_at`, `id` | **not kept** | See below. |

Blocked, by reason code (source id and code in `content-blocked.jsonl`, counts in the plan report): `title_length`
(Supabase allows 200 characters, the API 160: it is not cut short), `body_too_long` (the API 8000; Supabase has no limit),
`due_date_invalid`, `hand_in_invalid`, `class_not_copied`, `subject_not_copied`, `due_date_outside_terms`, `term_ambiguous`.
Left out with a warning (the rest of the item is copied): a need in the parent guide over 80 characters, more than 20
needs (the first 20 are kept), minutes that are not a whole number from 1 to 600.

What the API cannot keep:

- **Who set it.** The API stamps the person who sends the request, and its `teacher_name` is that person's name: every copied
  item shows the copying administrator as its teacher.
- **When it was set.** `created_at` is the time of the copy.
- **Hand-in marks (`assignment_submissions`) and the files handed in.** The only write is the learner's own
  (or a parent's, for a young learner) `PUT .../me/children/{learnerId}/homework/{homeworkId}/done`; staff and platform
  administrators have none, the tool has no learner or parent logins, and the API stamps the time itself. The count per school is
  in the plan report (`homework_hand_in_marks`, `homework_hand_in_files`).
- **Files and links on a homework item (`attachments`).** The API has no attachments (wave F3). Counted (`homework_attachments`).

## Learning materials

`learning_materials` -> `POST /v1/tenants/{tenantId}/learning-materials`, then `POST .../{id}/publish` for what was published.

| Supabase | API | Notes |
|---|---|---|
| `title`, `description` | same | Blank description is none. |
| `class_id`, `subject_id` | same | The API ids. |
| `url` | `url` | Only an https link the API accepts (no password in it, at most 2000 characters). |
| `published_at` | publish | Published stays published (the API stamps the time of the copy); **a draft stays a draft**. |
| `kind` (`document`, `video`, `image`, `audio`, `link`) | **not kept** | The API holds a link without a kind (warning for any kind but `link`). |
| `file_path`, `file_name`, `mime_type`, `size_bytes`, `created_by`, `created_at` | **not kept** | |

Blocked: `file_needs_bucket` (an uploaded file: the API holds no file bytes for materials, and an entry with the file
missing would only mislead; this changes when the file bucket exists), `link_not_accepted`, `title_length`,
`description_too_long`, `class_not_copied`, `subject_not_copied`.

## Announcements

`announcements` -> `POST /v1/tenants/{tenantId}/communications/announcements`, then `POST .../{id}/publish` for what was sent.
Written in the order they were sent, so the inbox order is kept.

| Supabase `audience` | API `audience` | Notes |
|---|---|---|
| `whole_school` | `whole_school` | |
| `role`, `roles` | same | Only the API's roles (`school_admin`, `teacher`, `parent`, `student`, `driver`, `staff`). |
| `class` | `class` | The API id of the copied class. Also reaches the class's **teachers** on the API (warning). |
| `form_level` | `form_level` | Matched on the year number alone. Also reaches that year's teachers (warning). |
| `user`, `people` | **blocked** `audience_named_people` | The API addresses people by login account and the copy makes none. These are the one-person notices (leave, behaviour, promotion). |
| `class` or `form_level` with `recipients` guardians or students | **blocked** `audience_recipients_unsupported` | The API cannot say "guardians only" and would reach both. |
| `role` guard or receptionist (or another role the API lacks) | **blocked** `audience_role_not_in_api` | They are copied as `staff`: the notice would reach every staff member. |
| `form_level` with a `level` while the school has classes of another level in that year | **blocked** `audience_level_ambiguous` | The API would reach both. |

Also blocked: `subject_length` (1-200), `body_length` (1-20000), `audience_class_not_copied`, `audience_unreadable`,
`audience_unknown_kind`.

What the API cannot keep:

- **Channels.** Every copied notice is created with `channels: ["in_app"]`. The API's default is also a **push**, and
  publishing a notice that lists push queues a push to every recipient: an old notice must never buzz a family's phone
  again, so push, SMS and e-mail are not repeated (warning on each notice that used them). A test and the rehearsal
  check that no push job or delivery row is made.
- **Who sent it, when it was written and when it was sent.** The API stamps the author (the copying administrator) and both
  times. The order they were sent in is kept by sending them in that order; their dates are not. A notice that says
  "this Friday" says it without the date it was sent. Whether to put the original date in the text is for the school to decide:
  the tool does not edit a notice's text.
- **A draft** is copied as a draft (it is never published), its author becomes the copying administrator.
- **Who read it (`announcement_reads`).** The API records a read only for the person themselves. Counted
  (`announcement_read_receipts`). When logins are created, every notice starts unread for everyone.
- **Files and links on a notice (`attachments`).** The API has none. Counted (`announcement_attachments`).
- **Signature requests** that a notice started on Supabase (e-signatures) are a different feature and are not copied.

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
- **Homework, learning materials and announcements** are copied (see above), except the hand-in marks, the files and
  links on homework and notices, read receipts, uploaded files, and notices to named people. The rest of Supabase's
  tables (about 120 of 135) are not read by this tool yet.
- **Attendance** is copied (see "Attendance" above), except cover for absent teachers (`coverage_assignments`),
  remote days (`remote_days`) and the medical and sick-bay marks (the sick bay files its own attendance mark;
  those marks are in the registers like any other, but the visit itself is not copied).
- A teacher's list of the subjects they can teach (`teacher_subjects`, the API's W2.8 is not built), health,
  transport, chat.

## Tests

`npx vitest run scripts/supabase-to-api`. The homework, materials and announcements tests (`lib/content.test.ts`, 31)
cover each mapping and every block reason, the parent guide, the audiences, the plan report without a name, the queries
(each one through the read-only guard, a lock or a second statement refused, paging from where the last page stopped, the
counts), the order of the calls, drafts staying drafts, in-app only, the ledger, a second run that sends nothing, a lost
ledger (matched one for one), a 429 waited out with the same key, and a refused record left out of the ledger. Mutation-checked
(each made a test fail, then was put back): channels not in-app only, a draft published (materials and announcements), a due
date in no term not blocked, an uploaded file not blocked, a notice to named people not blocked, a guardians-only notice not
blocked, a retired role not blocked, an ambiguous year level not blocked, an impossible calendar date accepted, the 8000-character
limit off, the adoption off, no idempotency key on the homework create, and a locking query passing the guard. The mapping, API client, sign-in and loader are covered, and each rule
above was mutation-checked. The attendance tests (`lib/attendance.test.ts`) cover the field mapping, every block
reason, the class-day batching and the refusal of an unsorted file, the ledger per class-day, a changed row being
sent again, replays and "newer on the API" being counted, a 429 with `Retry-After` being waited out and the same
register sent again with the same key, a refused row leaving its class-day open and its learner active, the
settings going in before the afternoon registers, and an early sign-out from today being sent and from another day
not. Mutation-checked: no placement check, `marked_at` dropped from the request, a class-day marked done after a
failed row, an earlier-day sign-out not blocked, the afternoon register not gated on the setting (each made a test
fail, then was put back).

Rehearsal of homework, materials and announcements (a throwaway Postgres and API on this machine, a SYNTHETIC snapshot of two schools, plan, `--apply`, `--apply` again, then counts read back through the API): 65 homework rows gave 57 items (8 blocked: 3 titles over 160 characters, 3 due dates in the break between terms, 2 instructions over 8000), 22 materials gave 16 (9 published, 7 drafts; 4 uploaded files and 2 http links blocked), 33 announcements gave 23 (21 published, 2 drafts; 4 to named people, 3 guardians-only and 3 to a retired role blocked), every notice in-app only, no push job or delivery row made. The second run created nothing (ledger 151 lines before and after, same API row counts). With the content lines of the ledger removed, a third run adopted all 96 records by what they say and created none. Two-step sign-in was switched off on that throwaway API (`MFA_ENFORCEMENT=off`); the sign-in path is unchanged and covered by `api.test.ts`.
