# Guardian CSV import

A school adds its guardians from a spreadsheet, after its learners. People page, **Import guardians from CSV**
(`apps/web/src/screens/admin/ImportGuardiansModal.tsx`). It is the guardian twin of the learner CSV import
(`apps/api/src/modules/imports/learnersCsv.ts`): the same preview-then-apply shape, the same ledger table
(`import_batches`, kind `guardians_csv`, migration 188), the same seven-day retention of a preview.

Until this, guardians were added one learner at a time (**Manage** on a learner, **Guardians**, **Add a guardian**), and
the learner CSV has no guardian columns.

## The file

One row is **one guardian for one learner**. The learner is found by admission number, so the learners must already be on
the roster (active). The first row is the header; columns can come in any order; names are not case sensitive.

| Column | | Rule |
|---|---|---|
| `admission_no` | required | An active learner of this school (matched ignoring case and spaces). |
| `guardian_name` | required | 1 to 120 characters; cannot start with `=`, `+`, `-`, `@` (spreadsheet formulas), the rule the learner import applies to a name. |
| `relationship` | required | `mother`, `father` or `guardian` (any case). No other word is guessed. |
| `phone`, `alt_phone` | optional | The directory rule: digits, `+`, `(`, `)`, `-` and spaces, 5 to 32 characters. Stored as typed. |
| `email` | optional | The directory rule, 254 characters at most. |
| `pays_fees` | optional | `yes`/`no`, `true`/`false`, `1`/`0`; blank means no. This is the guardian link's `is_primary_payer`. |

Any other column is refused (`Unsupported CSV header column: ...`), as are a repeated column and a missing required one.
At most 1,000 data rows and 1,000,000 characters per file (the learner import's limits).

There is no column for a class, because a guardian belongs to a learner and not to a class, and none for the learner's
name: a row never creates or changes a learner.

## Who is the same guardian

A parent with two children is on two rows and must become **one** guardian linked to both: the family app, the invitations
and the "who has not signed in yet" list all work per guardian record, and a second record for the same person means a second
invitation to the same e-mail address.

Two people (two rows, or a row and a guardian already on file) are the same guardian when **both** hold:

1. the names are the same ignoring case, Unicode composition and runs of spaces; and
2. they share an e-mail address (ignoring case) or a phone number (`phone` or `alt_phone`, compared by its digits only,
   so `0712 345 678` equals `0712345678` but not `+254712345678`).

The same name with nothing in common is a different person: nothing is merged on a name alone. A row with no phone and no
e-mail therefore always makes a new guardian (the preview counts them: `summary.without_any_contact`), with one exception that
keeps a second run of the same file from making them again: a guardian on file with the same name and no contact, already linked
to that very learner, is that row (`already_linked`). Listing such a guardian twice for one learner in one file is an error.

Between two rows of the file, details that disagree for one person are an error, not a silent choice (a different e-mail,
phone or alt phone: `phone differs from line 3, where the same guardian (...) is listed`); a blank on one row is filled in
from the row that has it. Against a guardian already on file nothing is compared and nothing is changed: **the import only
adds**. If several guardians on file match, the oldest is used.

## What a row can do (`outcome` in `sample_valid`)

| Outcome | Meaning |
|---|---|
| `create` | The first row of a new guardian: the guardian is made, linked to this learner. |
| `link_new` | Another learner for a guardian made by an earlier row. |
| `link_existing` | A guardian already on file, linked to this learner. |
| `already_linked` | That guardian is already linked to that learner. Counted (`summary.already_linked`), left as it is, **not an error**, so the same file can be run again. |

Errors name the line of the person's own file and stop the whole import: an unknown or archived learner, a bad
relationship / phone / e-mail / `pays_fees`, a wrong column count, the same guardian listed twice for one learner, details
that disagree, and a guardian whose earlier link to that learner was **removed** (the database keeps one link row per
guardian and learner, so an import cannot bring a removed link back; use **Manage**).

## API

| | |
|---|---|
| `POST /v1/tenants/{tenantId}/imports/guardians/preview` `{ csv }` | Checks the whole file and answers `{ preview }`: counts, up to 100 errors, `summary`, and the first 20 rows with their outcome. Writes only the batch (`import_batches`, status `previewed`) and the audit event. A file with errors keeps no rows in the batch. |
| `POST /v1/tenants/{tenantId}/imports/guardians/apply` `{ import_id }` | Checks the stored rows again against the school **as it is now**, then makes the guardians (`createGuardian`) and the links on guardians already on file (`addGuardianLink`), the same code and the same `directory.guardian.*` audit events as adding one by hand, in one transaction. `409` when the records changed since the preview (a learner archived, a link added); `400` when the preview had errors; `403` for anyone but the person who previewed it; `404` for a batch of another kind or school; a second apply returns the first result with `replayed: true`. |

**Permissions.** `resource.import.write` **and** `resource.guardian.write`, `resource.guardian.read`,
`resource.learner.read`: the import creates guardians (write), reads the guardians on file to avoid making a person twice
(read: otherwise the preview would tell a caller who is already on file), and reads learners. A full school administrator holds
all four. A People-area holder holds none of the guardian rights (FIG-1614 Option D), nor the import right, so they cannot.

**Audit.** `import.guardians.previewed` and `import.guardians.applied` (category provisioning, like the learner import), with
the batch id, the file's SHA-256 and counts; never a name, phone number or e-mail address. Once applied, the batch's
`preview_json` is replaced by the counts and the result; an unapplied preview is redacted when it expires after seven days
(the worker's `import_batches_expire_due`, which names the event `import.learners.preview_expired` for every kind).

## Not covered

- No update of a guardian already on file (a new phone number for someone listed again is ignored, deliberately: use
  **Manage**), and no archive or unlink.
- No import of the invitation: a guardian made here is not invited. Use **Sign-in invitations** afterwards; a guardian
  with no e-mail address can only be sent a phone link (the preview says how many have none).
- Wide files (one row per learner with `father_name`, `mother_name` columns) are not read; each guardian is a row.
- The learner who is "new to the school", the class, and any home or health data are the learner import's and are not here.
