# Automatic admission numbers

Migration `208_learner_admission_numbering.sql`, module `src/modules/directory/admissionNumbering.ts`.

A school can have the API give each new learner the next admission number in its own format: a prefix and a running number,
such as `KR-1043`. It carries on from the last number the school gave by hand or in its old system. The setting is **off** until the
school administrator turns it on, so no school's admissions change when this is released.

## What the school gives

One example: the last admission number it gave, such as `KR-1042`.

- Everything before the trailing digits is the **prefix** (`KR-`). It can be empty for plain numbers (`1042`).
- The trailing digits are the **number**. The next learner gets the number plus one (`KR-1043`).
- The count of those digits is the **padding**. `KR-0042` pads to 4 digits, so the next is `KR-0043`. A number that outgrows the
  padding keeps every digit (`KR-9999` is followed by `KR-10000`).
- To start a new series, the school types the number before the first one: `KR-0000` makes the first `KR-0001`.

Limits: at most 32 characters in all, at most 12 trailing digits, and at most 16 characters before them. The example cannot start
with `=`, `+`, `-` or `@` (spreadsheet formula characters, as for every admission number) and cannot have a space just before the
number.

## How numbers are given

- `POST /v1/tenants/{tenantId}/learners` with `admission_no` blank or left out gets the next number. The number is in the response.
  While the setting is off, a blank number is refused with `admission_no is required`, as before.
- A number the office types is always kept, whether the setting is on or off (for transfers and old numbers).
- A number already on the roster is skipped. That includes one typed by hand, one imported, and an archived learner's, compared
  without regard to capitals, as the unique index in migration 006 compares them. Numbers are never reused.
- Every other field is checked before a number is taken, so a refused learner takes no number. A rolled-back request gives its
  number back.
- The setting row is read `FOR UPDATE` before a number is given, so two people adding learners at the same moment wait for each
  other and never get the same number. The unique index still refuses a duplicate if one ever slips through.

### Learner CSV import

- While the setting is on, a row may leave `admission_no` blank, and the column itself may be left out. The preview counts these
  rows in `auto_numbered_count`.
- On apply, the blank rows get numbers in file order. A number the same file gives to another row is never handed out.
- The apply result lists `learners: [{ line, id, admission_no }]`, the learners it made. The web places each learner in their class
  from this list, because a row left blank can't be found by its number. A replay of an applied import does not carry the list.
- If the setting is turned off between preview and apply, the apply is refused and makes no one.

## Endpoints

| Method | Path | Permission | What |
|---|---|---|---|
| GET | `/v1/tenants/{tenantId}/admission-numbering` | `resource.learner.write` (whoever adds learners) | The setting, the next number it would give now (not reserved), and `roster_pattern`: the prefix most of the roster's numbers share and the highest number with it, to suggest where to carry on from |
| PUT | `/v1/tenants/{tenantId}/admission-numbering` | `resource.school_profile.write` (school administrator) | `{ enabled, last_admission_no? }`. The example sets the format and where to carry on from. Leave it out and only on/off changes. The first time the setting is turned on, the example must be given |

The PUT writes a `directory.admission_numbering.updated` audit event, with the new and previous settings.

## Web

- **School settings:** the "Admission numbers" card has an on/off box and "Last admission number your school gave". It is filled in
  from the roster's highest number the first time. While the administrator types, it shows the next number. It warns when the
  roster already goes past the example.
- **People, Add a learner:** while the setting is on, the admission number field says "Automatic: KR-1043" and can be left blank.
  The success line names the number given.
- **People, Import from CSV:** while the setting is on, blank numbers are accepted and shown as "automatic". After the import, the
  message says which numbers the blank rows got.

The phone apps never add learners, so they are unchanged.
