# Announcement reach (W2.18, API half)

Covers the capability flag `Announcements.reachCounts` (`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W2.18). API only, one read,
additive; the web half is a separate PR. Migration `140_announcement_reach.sql` adds one function and nothing else (no table, column,
grant or policy).

## What it answers

The announcement composer says "Reaches 120 people" next to each audience before anyone sends. On Supabase that was a count of
profiles. On the API an announcement is not delivered to a list of people: every account asks the server, when it opens its inbox,
"does this reach me?" (`communications_audience_reaches`, migrations 048, 063, 100 and 110). So the honest number is **how many accounts
would answer yes**, and this read counts exactly that, for the whole school at once.

| Route | Gate | Answers |
| --- | --- | --- |
| `GET /v1/tenants/{tenantId}/communications/announcements/reach` | `resource.announcement.write` (the composer's own permission) | `{ reach: { everyone, roles, classes, form_levels } }` |

```json
{ "reach": {
  "everyone": 412,
  "roles": [{ "role": "parent", "accounts": 250 }, { "role": "student", "accounts": 120 }, ...],
  "classes": [{ "class_id": "...", "parents": 31, "students": 22, "staff": 3 }, ...],
  "form_levels": [{ "form_level": 2, "parents": 61, "students": 44, "staff": 6 }, ...]
} }
```

- **`everyone` and `roles`**: accounts with a live membership at the school (`school_memberships.archived_at IS NULL`) whose user is
  active, in all and by role. Only roles with at least one account appear. A `whole_school` announcement reaches `everyone`; a `role`
  audience reaches that role's count; a `roles` audience reaches the sum of its roles.
- **`classes`**: one row for every active class, an empty one with zeros. For a `class` audience:
  - `parents`: parent accounts with a live link to a learner on the class roll (an active learner, an active guardian record, a live
    guardian-learner link, an account that is not revoked, a live `parent` membership). A parent with two children in the class is one
    account.
  - `students`: learner accounts for learners on the roll (not revoked, a live `student` membership).
  - `staff`: the class teacher and every teacher with a live teaching assignment to the class (an active staff record with an account and
    a live membership that is not `parent` or `student`).
- **`form_levels`**: one row for every form level that has an active class. The server matches a `form_level` audience on the level
  **number only** (Grade 1 and Form 1 are both level 1) and, for parents and learners, only on the **current academic year's** roll;
  staff are matched over every active class of that level. The counts are those, each account once.
- Counts, class ids, form level numbers and role names only. No person is named, so there is **no audit event** (like the lists of W2.2,
  these are aggregates; unlike them, nothing about one learner's health is involved).

## Why it is a definer function

Parent and learner accounts live in `guardian_accounts` and `learner_accounts`, which only the owner can read (migrations 099 and 110).
`family_my_children()` and `student_my_learner()` read them for ONE caller. `communications_announcement_reach()` reads them the same way
(an active user, a live link, an active guardian and learner, a live membership of the right role) but for everyone at once, and
returns numbers. It takes no argument: the school and the signed-in person are the ones the server set for the transaction, and it
refuses to run without them (`42501`). It is `STABLE`, writes nothing, has a fixed `search_path`, and only `figbloom_app` may execute
it (`docs/SECURITY-DEFINER-INVENTORY.md`). The route checks the permission before calling it.

The tests do not only compare the counts with a hand-made world: they **publish announcements to a class and a form level and read the
inbox of every account in the world**, and check that the accounts that see it are exactly the ones counted
(`test/announcements.reach.test.ts`, "the number is the number of accounts that see the announcement").

## Decisions and defaults

1. **Gate = `resource.announcement.write`**, the composer's permission, not `.read`: the counts show the size of the school's families
   and are an aid for writing, not for reading.
2. **Active users only.** A disabled user is in no count (they cannot sign in to see anything), also under `everyone` and `roles`. The
   audience function itself does not look at the user's status; this read does, because the question is who can read it.
3. **Staff are counted** for a class and a form level, because the server does reach them. Supabase's count named parents and learners
   only. The web half decides how to show it.
4. **A guardian with no account is not counted**, and nothing here says how many there are: the API has no cheap, honest count of
   "people who would want it but cannot see it". The composer should say that the number is accounts.
5. **A class on last year's roll still counts** for a `class` audience (the server looks at the class, not the year) and not for a
   `form_level` one (it requires the current year). Both are as the server does them.

## Found, not fixed

- **`recipients` is ignored by the server.** The Supabase composer lets the sender pick "parents", "learners" or "both" for a class or a
  year group and sends `recipients` in the audience. `communications_audience_reaches` never reads it, so a class announcement "to
  parents" is also seen by the class's learners and its staff. The test "pins what the server does with `recipients`" records that. The
  fix belongs to the audience function (a decision for the owner: honour it, or stop offering the choice on the API build); until then
  the counts here are the truth and the web must not offer a choice the server ignores.
- The description of `GET .../announcements/inbox` still says learner and guardian reach for a class or form level "remains deferred";
  migrations 099 to 110 made it live. Text only.

## Not built

- SMS and email cost previews (`Announcements.smsAndEmail`): no SMS or email is sent on the API.
- A count for one audience on its own (`POST` an audience, get a number): the composer needs every class and level at once, and one
  read of a few hundred small rows is cheaper than a call per choice.
- Paging: a school has tens or low hundreds of classes. If that ever stops being true the read can be paged without changing the
  shape of a row.

## What the web half can and cannot do

| Control | Can the read support it? | What the web must do |
| --- | --- | --- |
| `Announcements.reachCounts`: "N people" beside each audience, "Reaches N people" before sending, "Sent to N people" afterwards | **Yes.** `by role` for the whole school, parents, learners, teachers and staff; `classes` and `form_levels` for a class and a year group. | Map `roles` onto the composer's rows (staff = every role that is not parent, student or teacher). Show **accounts**, say so, and do not show a "parents only" or "learners only" number for a class or year group: the server sends to all of them, so the honest number is parents + learners + staff, and the choice should not be offered on the API build (finding above). |
| `Announcements.smsAndEmail` (SMS cost) | No. | Stays off. |

## Texts: the `sms` part (slice S2, migration 200)

The same read also answers "this reaches N phones" for the SMS channel, in an additive `sms` part:
`{ whole_school, classes: [{ class_id, phones }], form_levels: [{ form_level, phones }] }`. It is a different count from the account counts above:
a text goes to the guardian's phone number on file, not to an account, so a parent without the app is counted, a parent with three children is
counted once (one text per distinct normalised phone), and only numbers that can be texted are counted (`sms_normalise_kenya_phone`, the rule of
`normaliseKenyaPhone`). It follows the rules of the `announcement.sms` job (`src/modules/communications/announcementSms.ts`): an active, not archived guardian with a
live link to an active, not archived learner; a class is the learners on its roll now; a form level is the year NUMBER in the current academic
year; staff and learners are never texted. `communications_announcement_sms_reach()` is a second function next to `communications_announcement_reach()`
(which is unchanged) and returns counts and class ids only.

