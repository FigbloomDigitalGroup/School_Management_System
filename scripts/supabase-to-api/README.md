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
and **last** the archiving (an archived learner can no longer be placed, linked or marked, and an archived staff
member can no longer be made a class teacher or given a subject). A staff member whose class or subject links are
not all in yet is **not archived** that run; run again and it is archived once they are.

## Safe to stop and run again

- Every created record goes in `<state>/ledger.jsonl`, and every create carries an `Idempotency-Key`
  (`mig:<kind>:<source id>`). A second run changes nothing.
- A lost ledger is survivable for records the API can match by a natural key (years by label, terms by year and
  index, classes by name, learners by admission number): they are adopted, not duplicated.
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

Counted in the plan report as "not carried" because the API has nowhere to put them: learner address and map
location, birth certificate and UPI numbers, nationality, religion, previous school, photos, staff alternate
phone and leaving date, school settings, and a subject's KICD learning-area link. Not built yet: finance,
attendance, marks (see below).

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

## Passwords and logins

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
- **Attendance** can be copied with its dates (the term, class and placement must exist first).
- A teacher's list of the subjects they can teach (`teacher_subjects`, the API's W2.8 is not built), early
  sign-outs, health, transport, chat.

## Tests

`npx vitest run scripts/supabase-to-api`. The mapping, API client, sign-in and loader are covered, and each rule
above was mutation-checked.
