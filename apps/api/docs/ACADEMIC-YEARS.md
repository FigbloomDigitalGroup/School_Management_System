# Academic years: they do not overlap

Owner decision of 5 Dec 2026: "Yes, make the API refuse them." Found in a real run on the API: a year of 1 Jun 2027 to
31 May 2028 was accepted next to one that starts on 1 Jan 2027, so two years started in the same calendar year and the web's
"the year of that number" (`apiEnsureAcademicYear`, `packages/shared/src/api/setupApi.ts`, which finds a year by the calendar
year its `starts_on` falls in) picked whichever the list returned first.

## The rule

Two academic years of the same school overlap when they share at least one day: `start_a <= end_b AND start_b <= end_a`,
with both ends counting as days of the year. 1 Jan to 31 Dec 2030 followed by 1 Jan to 31 Dec 2031 is fine (the second
starts the day after the first ends); 31 Dec 2030 to 30 Dec 2031 next to the first is not, and a one-day year inside another
is not. Only years of the SAME school are compared: another school's years never count, and the same dates in two schools are
two unrelated facts. The table has no archived flag, so every year of the school counts. A label the school already uses
(without regard to case or surrounding spaces) still answers its own 409 first, whatever the dates.

`POST /v1/tenants/{tenantId}/academic-years` (`createAcademicYear`, `src/modules/academics/structure.ts`) refuses a new year
that overlaps with **409**, error code `conflict` (the code and status of a duplicate label, of a duplicate class name, and of
every other conflict with existing data in `API-CONVENTIONS.md`), and the sentence:

> The dates overlap another academic year of this school. Two academic years cannot share a day.

It names no label, date or id of the other year. Nothing is written when it is refused: the current year is not cleared, no
audit event is recorded.

## How it is checked, and what is not checked

- **In code, not in the database.** There is no exclusion constraint and no migration: a school that already holds
  overlapping years must keep reading them, and a constraint added now would fail on data nobody here can see. Years that are
  already in the table are never examined; reads (`GET /academic-years`, `GET /academic-years/{id}`, the terms, classes and
  everything that joins to a year), `POST .../set-current` and every other route behave as before. Only a NEW year is checked,
  against every year the school holds.
- **Same transaction, behind a per-school lock.** The create takes `pg_advisory_xact_lock(hashtextextended('academic-years:<school id>', 0))`
  and then reads and inserts, so two simultaneous creates for one school run one after the other and the second sees the first.
  A row lock (`FOR UPDATE`) cannot do this: the insert the other request has not made yet leaves no row to lock, and a school
  with no year near the dates has nothing to lock at all. The lock is released at commit or rollback. It is scoped to the
  school, so creates in different schools never wait on each other.
- **Writes that bypass the API are not covered**: a database owner who inserts or updates `academic_years` directly (the
  tests do, to build a school that already has overlaps) is not stopped by this rule.
- **No route edits a year's dates.** The only writes to `academic_years` are create and set-current (the table grants the
  application role `UPDATE` on `starts_on` and `ends_on`, but no code uses it). So there is no update route to check, and no
  rule about a term sitting inside its year exists to keep (`POST /academic-terms` checks only that the year belongs to the
  school and the term index is free). `test/academics.yearOverlap.test.ts` pins that PATCH and PUT on a year are 404: whoever
  adds a route that changes a year's dates must apply this rule there too, with the same lock, and update this file.

## Finding overlaps that are already there

Production data may already hold overlapping years. This query is read only. Run it against the school's database as the
owner (or as the application role after scoping to one school); it lists each overlapping pair once, by label and dates:

```sql
-- READ ONLY. Every pair of academic years of one school that share at least one day.
SELECT a.label  AS year_a, a.starts_on AS starts_a, a.ends_on AS ends_a,
       b.label  AS year_b, b.starts_on AS starts_b, b.ends_on AS ends_b
FROM academic_years a
JOIN academic_years b
  ON b.tenant_id = a.tenant_id
 AND b.id > a.id                                  -- each pair once
 AND a.starts_on <= b.ends_on AND b.starts_on <= a.ends_on
WHERE a.tenant_id = '<the school id>'
ORDER BY a.starts_on, b.starts_on;
```

To count them for every school in the database, with no names, drop the `WHERE` line and group:

```sql
SELECT a.tenant_id, count(*) AS overlapping_pairs
FROM academic_years a
JOIN academic_years b
  ON b.tenant_id = a.tenant_id AND b.id > a.id
 AND a.starts_on <= b.ends_on AND b.starts_on <= a.ends_on
GROUP BY a.tenant_id
ORDER BY overlapping_pairs DESC;
```

No rows means the school is clean. The API does not fix an overlap for the school: which of two years to shorten is the
school's decision, and nothing edits a year's dates today. Until one is shortened (by the database owner), "the year of
that number" in the web still returns the first of the two years that start in that calendar year.

## What the web and the copy tool see

- **The web** always makes a calendar year, 1 January to 31 December (`yearBody`), when it makes one (Start a term, Set up
  next year). A school whose own year is not a calendar year (for example 1 Jun to 31 May) will now get this 409 when the
  web tries to make the calendar year that overlaps it; `apiEnsureAcademicYear` re-reads on a 409, finds no year of that
  number, and shows the API's sentence. Whether the web should offer to pick the dates is open (see the change entry).
- **`scripts/supabase-to-api`** makes one year per Supabase term `year` number, from the earliest to the latest term date
  of that number. If a school's terms are dated so that two numbers overlap, the API now answers 409 for the second year
  when the copy runs; it is not planned or blocked beforehand.
