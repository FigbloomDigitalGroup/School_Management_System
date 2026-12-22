# Learner updates CSV import

A school changes what it knows about learners **already on its roster** from one spreadsheet: their details, their class, their
bus route and stop, their activities and their boarding house. It is the third kind of import, next to the learner CSV
(`apps/api/src/modules/imports/learnersCsv.ts`, which creates learners) and the guardian CSV (`guardiansCsv.ts`): the same
preview-then-apply shape, the same ledger table (`import_batches`, kind `learner_updates_csv`, migration 197), the same seven-day
retention of a preview. The module is `apps/api/src/modules/imports/learnerUpdatesCsv.ts`.

The learner CSV only **creates** learners (and refuses an admission number that is already there). This import is for the
second spreadsheet: the one the school already has about transport, clubs and houses.

## The owner's rules

These were decided by the school's owner and are not options:

1. **A bus route or stop that is not in the school is refused.** The row is an error. An import never creates a route, a stop, a
   class, an activity or a house.
2. **Health information is not imported.** There are no health columns, and a file that has one (`allergies`, `blood_group`,
   `medical_conditions`, `medications`, ...) is refused with a line saying so. (The old import asked for the family's signed
   consent before saving allergies; the new system has nowhere to record that consent.)
3. **Fill gaps and add only.** Class and boarding house are given only to a learner who has none; a learner already in a
   different class that academic year, or in a different house, is a **notice** in the preview and is left as they are. Activities
   are only ever added, never removed. The bus route, stop and trip are simply set to what the file says (a bus assignment is an
   upsert).
4. **A blank cell means "leave as it is".** An import never clears a value. A value equal to what the school already has is "no
   change", not an error.

## The file

One row is one learner. The first row is the header; columns can come in any order; names are not case sensitive and are
trimmed. `admission_no` is required, plus at least one other column. Any other column, a repeated column, more than 1,000 data
rows, more than 1,000,000 characters or a field of more than 1,000 characters is refused (the learner import's limits and CSV
reader).

**At most 500 changes in one file** (`MAX_WRITES_PER_FILE`). A change is one write: a learner's details (however many fields),
a class placement, a bus assignment, each activity added, a house allocation. A file over the limit is refused at preview with a
`400` that says how many changes it would make and to split it (one file per class, or fewer columns per file); nothing is kept.
Why: every change goes through a screen's own write function, one after another in one transaction, so the apply's time follows
the writes, not the rows. Measured locally: about 20 to 25 ms a write in the API test harness (117 s for 1,000 rows touching all
five groups, 41 s for 2,000 writes), but about 150 ms a write on a full local stack applying a real school's file (396 changes in
about 60 s). The web client waits up to 120 s for the apply and the load balancer's idle timeout is 120 s, so 500 writes (about
75 s at the slower rate) keeps a margin. A bus list of up to 500 riders fits in one file. Production timing has not been measured;
if it is much faster, the limit can be raised (one constant).

`admission_no` must be an **active** learner of this school (ignoring case and spaces). A number that is not in the school is a
row error (*add them with Import learners first*); so is an archived learner, and so is the same number on two rows.

### Details (`resource.learner.write`)

`full_name`, `gender`, `date_of_birth`, `boarding`, `new_admission`, `home_address`, `home_landmark`, `home_lat`, `home_lng`,
`birth_cert_no`, `upi_no`, `nationality`, `religion`, `previous_school`.

The rules and limits are the learner screen's (`PatchLearnerSchema` in `routes/learners.ts` and `validateLearnerFields`): name up to
120 characters, `male`/`female`, a real `YYYY-MM-DD` date that is not in the school's future, `yes/no/true/false/1/0`,
`home_address` 300, `home_landmark` 200, `birth_cert_no` 30, `upi_no` 20 (both upper-cased), `nationality` and `religion` 80,
`previous_school` 160. `home_lat` (-90 to 90) and `home_lng` (-180 to 180) come **together**; a row with only one is an error.
Text that starts like a spreadsheet formula (`=`, `+`, `-`, `@`) is refused, as the learner import refuses it in a name, but
numbers are not, so a negative latitude is fine. Only the fields that are not blank **and** differ from the school's value are
written, with the same `updateLearner` the learner screen uses (so `directory.learner.updated` is audited as it always is).

### Class (`resource.academics.write`)

`class`. Matched against the school's active classes by the web import's key (`classKey()`): any case, runs of spaces as one,
stray punctuation at either end ignored (`Grade 3 .` is `grade 3`). Two classes of one year that only differ by what the key
ignores (`Form A`, `Form A.`) cannot be told apart and are refused (*matches more than one class*). A class belongs to one
academic year: a name that exists in several years means the **current** year's class; a name that exists only in a past year is
that class, with a notice that it is not the current year.

If the learner has no active class membership in that class's year, they are placed (`assignLearnerToClass`). Already in that
class: no change. In **another** class that year: a notice (*already in Grade 4; class Grade 3 not given (move them from
Manage)*), left as it is.

### Bus (`resource.transport.write` and `resource.transport.read`)

`route`, `stop`, `trip`. The route is matched by name (same key) among active routes, the stop by name among the **active** stops
of that route. An unknown route or stop is an error naming it. `route` without `stop`, `stop` without `route`, or `trip` without
both is an error (a rider with no stop breaks the billing run). `trip` is `two_way` or `one_way` (also `two way`, `One-Way`, in
any case); blank keeps the rider's current trip (a new rider is two way), exactly as `assignLearnerTransport` treats an absent
trip. The same route, stop and trip as now is no change.

A **boarder** is not put on a bus (the People screen gives boarders no bus choice): the row is an error. A learner counts as a
boarder after this row's own `boarding` change, so `boarding=no,route=...` for a current boarder is fine and
`boarding=yes,route=...` is not. The vehicle's seats are counted the way `assignLearnerTransport` counts them, including the
riders earlier rows of the file put on the route (*route X is full*).

Notices, not errors: the stop has no fare band (*cannot be billed transport until Kahawa has a fare band*), and a one-way rider on
a band with no one-way price.

### Activities (`resource.activity.write` and `resource.activity.read`)

`activities`: names separated by `;` (`Chess Club; Ballet`). Matched by name (same key) among open activities; an unknown
activity is an error, and so is one that is closed or archived (it takes no members). Already a member: no change. Already in
**another activity of the same fee** (the one-activity-per-fee rule): a notice, that activity is skipped, nothing is moved
(`replace` is never used). Members are added with `addMember` and no role. A notice on **line 0** (about the whole file) says
that joining a paid activity does not add a charge to an invoice that has already been billed.

### Boarding house (`resource.learner.write`, what the allocation route needs)

`house` and `bed`, **together** (one without the other is an error). The house is matched among active boarding houses. A learner
with no active allocation is allocated; in the same house: no change; in another house: a notice (*already in Tsavo; Mara not
given (left as is)*). Capacity is counted across the rows of the file: a house that would go over is a row error. A learner who
is not marked as a boarder is allocated with a notice only (the route allows it), and so is a mismatch with a boys' or girls'
house. The allocation is the shared `allocateLearnerToHouse` (`modules/directory/boardingAllocations.ts`), which the
`POST /boarding/allocations` route calls too; the import allocates with no academic year.

## Preview and apply

| | |
|---|---|
| `POST /v1/tenants/{tenantId}/imports/learner-updates/preview` `{ csv }` | Reads the whole file and answers `{ preview }`: `import_id`, `row_count`, `valid_count`, `error_count`, `errors` and `notices` (each `{line, message}`, the first 100 of each, with `errors_truncated` and `notices_truncated`), `groups` (which of `details`, `class`, `bus`, `activities`, `house` the file has), `summary` and `sample`. Writes only the batch and the audit event. A file with errors keeps no rows in the batch. |
| `POST /v1/tenants/{tenantId}/imports/learner-updates/apply` `{ import_id }` | Works the plan out again against the school **as it is now**, inside one transaction, and writes through the existing write paths. `409` when the plan is not the one that was previewed (a learner archived, a class placed, a bus or a house filled since; the message says to preview again); `400` when the preview had any error (all or nothing); `403` for anyone but the person who previewed; `404` for a batch of another kind or school; `409` once the preview has expired; a second apply returns the first result with `replayed: true`. |

`summary` is `{ learners_changed, unchanged_rows, details_changed, class_placed, bus_set, activities_added, houses_allocated }`:
`learners_changed` counts a learner once however many things change for them, `unchanged_rows` are valid rows with nothing to
write, `details_changed` counts learners, `activities_added` counts memberships. `sample` is up to 20 rows **that change
something**, in file order, each `{ line, admission_no, full_name, changes }` with the changes in plain words (`Bus: Route 2,
Kahawa stop, two way`). The apply result has the same seven numbers.

Apply checks the stored rows with the same validation as the preview, plans again, refuses a plan that has any error or whose
fingerprint (the rows' writes and the notices) differs from the one stored at preview, then writes, row by row in file order:
details, class, bus, activities, house. Every write path keeps its own audit event (`directory.learner.updated`,
`academics.membership.assigned`, `transport.learner.assigned`, `activities.member.added`, `boarding.allocation.created`).

## Permissions

Before the file is read: `resource.import.write` and `resource.learner.read` (the standard audited 403). Then, as soon as the
header is known, **each group the file has** also needs what that group's own screen needs: details and house
`resource.learner.write`, class `resource.academics.write`, bus `resource.transport.write` and `resource.transport.read`,
activities `resource.activity.write` and `resource.activity.read`. The apply checks the same, from the groups the batch
remembers. A full school administrator holds all of them. No permission was added or widened. The import right itself is held
only by the school administrator, so a People-area or Transport-area holder cannot import; the per-group checks make sure that
changes if the right is ever lent more widely.

## Audit

`import.learner_updates.previewed` and `import.learner_updates.applied` (category provisioning, like the other imports), with the
batch id, the file's SHA-256, counts and the group names: never a name, address or value. Once applied, the batch's
`preview_json` is replaced by the counts and the result (`redacted: true`); an unapplied preview is redacted when it expires
after seven days (the worker's `import_batches_expire_due`).

## Not covered

- Health information (decided: out).
- Removing or moving: a learner in another class, house or activity of the same fee is left alone; no column clears a value.
- Creating anything the school does not have: routes, stops, classes, activities, houses.
- Guardians (the guardian CSV) and creating learners (the learner CSV).
- Marking a learner as leaving or archiving them.
