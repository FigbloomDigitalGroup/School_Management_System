# Class promotion (W2.15, `Setup.promoteClass`)

Status: API merged (#533), tested on a disposable database. Two follow-ups of 5 Dec 2026, built on `feature/api-promotion-teacher-reason` and not yet merged: the class teacher may promote their own class, and the reason a learner leaves is stored (migration 148). A third, stacked on those two (`feature/api-promotion-roster`, no migration): one read that gives the Promote window everything about a class, for the same people ("The roster read" below). The web half (the Promote screen on the API build, `Setup.promoteClass` switched on) is built on `feature/web-class-promotion-w215`: see `docs/web-on-api/setup-classes-subjects.md`, "Promoting a class". The web makes a later year's classes with the Classes page's **Set up next year** (`docs/web-on-api/setup-classes-subjects.md`, "Where next year's classes come from"): the year without making it current, then the classes, all through routes that already exist, so Promote has somewhere to move learners. Roadmap row: `docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, section 6, W2.15.

## What Supabase does today

Admin, Classes, **Promote** on one class (`apps/web/src/screens/admin/PromoteClass.tsx`, `packages/shared/src/schoolSetup.ts`):

- One row per active learner of the class. Each row has a target: **Repeat** (stays), any other class of the school, **Graduating** or **Leaving**. A default is pre-picked (the next form level, the same stream if there is one, else any class of that year, else Graduating). A "promote if exam mean is at least N" button sets the rows from the latest published exam.
- Apply does three separate writes, with no transaction: learners marked Graduating or Leaving get `students.active = false` (no archive stamp, and the two are not told apart); the others are moved with `students.class_id = target`, once per target class; a Repeat row is not touched. Then an in-app notice goes to every guardian and to the learner's own login.
- The old class stays as it was. Fees, the timetable, teaching assignments and streams are not touched. On Supabase a class has no academic year (it is a level and a form level), so "next year" is only a choice on the screen.

## What the API does

A class belongs to one academic year. A learner has at most one open membership per year (`class_memberships`, a partial unique index on tenant, learner and year). Today the API places a learner in a class and ends a membership one learner at a time (`POST /class-memberships`, `POST /class-memberships/{id}/archive`), and a learner who leaves is archived (`POST /learners/{id}/archive`, which also ends every open membership).

`POST /v1/tenants/{tenantId}/classes/{classId}/promotion` does the whole move in one transaction. For the learners it names (all of them active members of the class):

- their membership in this class ends (`active = false`, `archived_at = now()`; the row stays as history);
- a **mover** gets a new membership in the target class, in the target class's year;
- a **leaver** or a **graduate** is archived, exactly as `POST /learners/{id}/archive` does it (the learner row, and every membership still open), and the reason (`left` or `graduated`) is stored on the learner in the same update;
- a learner who is not named stays in the class, untouched.

If anything is refused, nothing changes.

## Differences

| | Supabase | API |
|---|---|---|
| Atomic | No (three writes) | Yes, one transaction |
| Target class | Any other class | Only an active class of a LATER academic year than this class |
| Repeat | A row that stays in the class | Not a thing: leave the learner out of the call, or move them to a class of the next year (usually the same level) |
| Graduating / Leaving | Both set `active = false`; the two are not told apart | `graduates` (reason `graduated`) and `leavers` (reason `left`): both archived, with the archive stamp, and the reason is stored on the learner (`departure_reason`, migration 148) and shown on the learner read |
| Who may promote | The Academics area (screen access) | `resource.academics.write`, or the CLASS TEACHER of the class (moves only; see "Permission") |
| Old membership | The learner's `class_id` is overwritten | Ended and kept as history |
| Notices to guardians | Sent by the screen | Sent by the call itself, in the same transaction, when `notify_families` is true (migration 149, "Family notices") |
| Exam-mean button | On the screen | Not part of this call (`fetchLatestExamMeans` has no API read) |
| Learners per call | Not limited | 500 |

## The route

`POST /v1/tenants/{tenantId}/classes/{classId}/promotion` (operationId `promoteSchoolClass`, tag `academics`).

Body (every list optional, but something must be named; unknown fields are refused):

```json
{
  "moves": [{ "to_class_id": "<uuid>", "learner_ids": ["<uuid>", "..."] }],
  "leavers": ["<uuid>", "..."],
  "graduates": ["<uuid>", "..."],
  "notify_families": true
}
```

`notify_families` (optional boolean, default false) is the owner's "same notices as Supabase" (see "Family notices"); without it the call behaves exactly as it did.

`leavers` (withdrawn from the school, stored as `left`) works exactly as before; `graduates` (completed their last class, stored as `graduated`) is the optional sibling added on 5 Dec 2026. Both take the learner off the roll the same way.

Response `200`: `{ "promotion": { "promotion_id", "class_id", "moved", "left", "departures": { "graduated", "left" }, "destinations": [{ "class_id", "count" }] } }`. `left` is everyone taken off the roll (`departures.graduated + departures.left`, so for a call with no `graduates` it is the number of leavers, as before); `departures` is the count per reason (the field is new; the others are unchanged). `destinations` is in the order of the request. When the request sent `notify_families: true` the answer also carries `"notices": { "sent": N }` (omitted otherwise). The response holds counts, never a learner or a recipient.

**Permission** (decided before the body is read, so a refused caller gets 403 whatever they send):

- A holder of `resource.academics.write` (the right that guards `class-memberships` writes) may promote any class, as before, and needs `resource.learner.write` as well when `leavers` or `graduates` is not empty (archiving a learner needs it).
- The **class teacher of this class** may promote it too (owner decision of 5 Dec 2026): a caller with `resource.teaching.read` (a teacher, never a parent, student or driver; the membership must be live) whose linked, active staff record is the one recorded as the class teacher of this active class (`userIsClassTeacher`, the rule early sign-outs use). Only the class teacher: a teaching assignment in the class is not enough, and neither is being the class teacher of another class. They may move learners without either right above.
- **Open question, safe default in force:** a class teacher who names `leavers` or `graduates` is refused with 403 unless they also hold `resource.learner.write` (they do not by default). The default is one constant, `CLASS_TEACHER_NEEDS_LEARNER_RIGHT_TO_TAKE_OFF_ROLL` in `src/modules/academics/promotion.ts`; set it to `false` to let a class teacher take learners off the roll in their own class too (a one-line change; the tests for both outcomes are in `test/classes.promotion.test.ts`, "naming leavers or graduates is refused" and "who also holds the People right"). Someone who holds `resource.academics.write` is not affected by it.
- Everyone else (a teacher of another class, a plain teacher, a teaching-assignment teacher who does not lead the class, a class teacher whose staff record is not linked, is archived or whose membership has ended, a parent, a learner, a driver, another school's member) gets the same audited 403 as before, whether the class exists or not.

**Limits:** at most 500 learners in one call (movers, leavers and graduates together), at most 50 target classes, each learner named once across `moves`, `leavers` and `graduates`, and each target class named once (ids compare in lower case). The body stays far under the API's 64 KiB limit.

**The reason on the learner:** `learners.departure_reason` (migration 148) is NULL, `graduated` or `left`, and is set only on a learner who is off the roll. Promotion sets it in the same UPDATE that archives the learner; `POST /learners/{id}/restore` clears it; `POST /learners/{id}/archive` takes no reason (and so records none: the learner reads NULL, as does every learner archived before the migration). The learner read (`GET /learners`, `GET /learners/{id}`, and the create, update, archive and restore answers) carries it as an optional nullable field, `departure_reason`, so an alumni list or a leaving certificate can read it. There is no filter on it yet.

**Errors** (every refusal rolls the whole call back):

| Status | When |
|---|---|
| 400 | a target class is unknown, in another school, archived, or not in a later academic year than this class (the same sentence for the first three); the class is archived; nothing named; a learner (in any two of `moves`, `leavers`, `graduates`, or twice in one) or a target class named twice; over a limit; a malformed id or unknown field |
| 403 | not a holder of `resource.academics.write` and not the class teacher of this class; or missing `resource.learner.write` with `leavers` or `graduates` (also for a class teacher, see "Permission"); another school's member |
| 404 | the class is not in this school (an unknown id and another school's id look the same) |
| 409 | a learner named is not an active member of this class. An unknown id, another school's learner, a learner who already moved, one who left and one who is archived all get the same sentence, so ids cannot be probed. Or a learner already has a class in the year they would move to |
| 422 | the `Idempotency-Key` was used with a different request |

**Idempotency:** optional `Idempotency-Key` (API-CONVENTIONS.md). The same key and body again answers `200` with the first answer and `Idempotent-Replayed: true` and changes nothing. A promotion has no row of its own, and the API cannot read the audit table, so a replay is answered from the request itself (an all-or-nothing call always did exactly what it said). Without a key, a repeated call is refused with 409 because the learners have moved.

**Audit:** one event, `academics.class.promoted` (classified `provisioning`, worded "Class promoted" in the school audit log), with `promotionId`, `classId`, `moved`, `left`, `departures` (`graduated` and `left` counts), the target class ids with counts and, only when the families were to be told, `notices` (`sent`, and how many were `promoted`, `repeat`, `graduated` and `left`). Never a learner's id or name, never a recipient. The actor is the person who promoted, a class teacher included.

**Locks:** the class being promoted is locked (`FOR UPDATE`, as `archiveClass`), each target class `FOR SHARE` (so it cannot be archived while learners are placed in it), the learner rows in id order (the order `archiveLearner` takes them in). Years only move forward, so two promotions cannot wait on each other in a circle.

**Not done by this call:** the current academic year is not changed; fees and invoices, the timetable, teaching assignments, class teachers and attendance history are not touched; no notice is sent unless `notify_families` is true.

## Family notices

Owner decision of 5 Dec 2026: send the family the same notices Supabase sends (`messageFor` and `notifyGuardians` in `apps/web/src/screens/admin/PromoteClass.tsx`, `fetchGuardianProfileIds` and `sendInAppNotices` in `packages/shared/src/schoolSetup.ts`). Built in migration 149, `src/modules/academics/promotionNotices.ts` and `promoteClass`. It is OFF unless the request sends `"notify_families": true`, so every existing caller, test and fingerprint behaves as before; the web half sends true.

**The four texts**, word for word (name = the learner's full name, X = the class promoted, Y = the class moved into):

| What happened | Subject | Body |
|---|---|---|
| repeat | `${name} will repeat ${X}` | `${name} will repeat ${X} next term rather than moving up. Reach out to the school office if you'd like to talk it through.` |
| left (`leavers`) | `${name} has left ${X}` | `${name} is no longer enrolled at the school as of this term's promotion round.` |
| graduated (`graduates`) | `Congratulations, ${name}!` | `${name} has completed ${X} and graduated. Congratulations on this milestone!` |
| promoted (any other move) | `Congratulations, ${name}!` | `${name} has been promoted from ${X} to ${Y}. Well done this year!` |

A learner who is not named stays in the class and gets no notice (on Supabase a "stay" happened only through the Repeat choice, and that is a move on the API; see the next paragraph).

**How the call knows a move is a repeat.** On Supabase a repeater stayed in the class (target = source). On the API a class belongs to one academic year, so repeating is a MOVE into next year's class of the SAME year group, and texts "repeat" and "promoted" cannot be told apart by the target alone. The decision: the call carries no new field for it. A move is a repeat when the target class has the same `form_level` as the class being promoted (both set, and the same `education_level` when both classes say it: Playgroup, PP1 and Grade 1 are all form level 1); where either class has no `form_level`, when it has the same `education_level` and the same name (case and spacing ignored). It is read from the two classes inside the call (`isRepeatMove`), so a client cannot tell the family one thing and do another, and the existing request shape, limits and fingerprint are untouched. Why not an explicit flag: a per-move flag would clash with "each target class named once" (a repeater and a mover sharing a target) and would be one more thing for every client to get right; a separate `repeaters` list would be a second list to keep consistent with `moves`. What it cannot do: a school that gives its classes no form level and names next year's classes differently ("Baby" to "Baby A") reads as "promoted from Baby to Baby A"; a move between pathways of the same form level reads as a repeat. If a school needs it, an optional per-move `repeat` flag that overrides the rule can be added later without breaking anything.

**Who is told.** Per learner named: every guardian account of the learner AND the learner's own login if they have one (as Supabase: the guardians' profiles plus the learner's own). Only accounts that can sign in and read the notice: a parent needs a live account link (not revoked), an active user, a parent membership of this school that is not archived, an active guardian record and a live guardian-learner link; a learner login needs a live learner account (not revoked), an active user and a student membership that is not archived; the school must not be suspended. A guardian with no account, a revoked or archived one, another learner's guardian, another school's guardian and the guardians of a learner who stayed are not told. A learner nobody can reach is not an error: no rows, and `notices.sent` counts only what was written.

**What is written.** One `communications_announcements` row per recipient, exactly what the Supabase screen wrote: audience `{"kind":"user","user_id":...}`, channels `["in_app"]`, published now, author = the person who applied (a class teacher included). The API's announcements do target one user (`communications_audience_reaches`, migration 110, answers `kind = user` for that account), and the behaviour notices (`sendSeriousNotices`) already use this exact mechanism, so the notice is in the parent's and the learner's `GET /communications/announcements/inbox` like any announcement (the test reads it through that route, with a real parent login and a real learner login, and checks another family does not). No push: Supabase sent none, and the behaviour notices send none (the sick-bay notices do push, but they are medical alerts and a separate row type). It is two statements however many people are told (one read of the recipients with the learners' names, one set-based insert), so 500 learners times their guardians is two round trips.

**The safety bound (inside the database).** `guardian_accounts` and `learner_accounts` are owner-only, so the recipients come from one narrow SECURITY DEFINER function, `class_promotion_notice_users(class, learner_ids[])` (migration 149; `STABLE`, `search_path = pg_catalog, pg_temp`, no PUBLIC execute, execute for `figbloom_app` only, listed in `test/securityDefiner.test.ts` and `SECURITY-DEFINER-INVENTORY.md`). It needs a school and a signed-in account in the request, at most 500 learners, and it answers only for a learner that THIS TRANSACTION promoted out of that class: Postgres `now()` is the transaction's start time, so a row stamped `now()` was written by the asking transaction and no other. Concretely the learner's membership in the class was ended now AND either the learner was taken off the roll now with a reason recorded (only promotion writes `departure_reason`; `POST /learners/{id}/archive` records none, so an ordinary archive cannot be used) or the learner has an active membership created now by the caller in a class of a LATER academic year. It returns only (learner id, account id) pairs: no name, no phone, no e-mail. Asked from any other transaction (a later request, the school administrator exploring, another school's administrator) it answers nothing, which `test/classes.promotionNotices.test.ts` proves case by case against the app role.

What it cannot guarantee: (1) it does not know the call was the promotion route; any code of this API that, inside one transaction, ends a learner's membership in a class and places or archives them the way promotion does would pass the same bound (today only `promoteClass` does; a code review of any new route that does both is the guard). (2) A learner taken off the roll has no recorded "by whom", so for departures the bound is "this transaction" (a transaction has one signed-in account) and not the actor column that exists for moves. (3) Two transactions have different `now()` in practice (microsecond resolution); a collision would need the same actor, the same class and the same learners in the same microsecond, and then both are legitimate promotions of the same people. (4) It tells the caller who the learner's reachable accounts are (opaque ids), which the caller needs to write the rows; the route never returns them.

**Idempotency.** `notify_families` is part of the `Idempotency-Key` fingerprint ONLY when it is true. A body that leaves it out or sends false has exactly the fingerprint it had before the field existed (so a retry of an old-shape call is still a retry, and a key used with absent and with false is one request); the same key with `true` is a different request and gets the existing 422. A replay with the same key and body answers `200`, `Idempotent-Replayed: true`, the same `notices.sent`, and writes nothing: the replay path never runs the promotion, and a promotion has no row, so the count is kept with the key (the type recorded with it is `class_promotion` or `class_promotion:notices=N`, read back by `noticesSentFromResourceType`). A retry without a key is refused with 409 because the learners have moved, and tells nobody.

**Failure.** Same transaction. The notices are written inside the promotion's transaction after its last write; if reading the recipients or inserting a notice fails, the whole promotion is rolled back (memberships, archives, audit event, idempotency key) and the caller gets a 500 and can retry with the same key. The owner chose "the same notices as Supabase", and a promotion that quietly told nobody is worse than one that is retried. Tested with an injected failure on the insert: nothing changes, then the retry with the same key works.

**Limits and audit.** The 500-learner limit bounds the recipients (500 times each learner's guardians and login); the insert is one set-based statement. The audit event gains `notices` counts only when the families were to be told (see "Audit"). The class teacher's call may send notices exactly for what the call allows (moves only unless they also hold the People right); asking for notices widens nothing: the permission checks run before the body is read, as before.

**What the web half needed, and is done (6 Dec 2026, web and shared only, no endpoint change).** `ApiPromotionInput` takes `notifyFamilies` and `apiPromoteClass` puts `notify_families: true` in the body ONLY when it is true (a call without it is the call it was, so an API from before migration 149 still accepts it); the Promote window on the API build ALWAYS asks (`promotionCallInput`; no opt-out, as Supabase's window always sent them), and the `Idempotency-Key` signature (`promotionSignature`) covers it, so a retry with the same choices keeps its key. Before Apply the window says that each guardian and the learner's own login gets a notice in the app, that a learner moved into a class of the same year-group (a repeat) is announced as repeating, and that a learner left at Stay is not named and not told anything; the confirm sentence ends with who will get a notice. After Apply the toast adds the count from `notices.sent` ("7 notices sent.", "1 notice sent."; for 0, "No one could be reached with a notice (no guardian or learner login linked)." as a plain line, not an error; an answer without `notices` gets the sentence it always got). A 500 (the notices could not be written, so the API rolled the whole promotion back) is treated like no answer at all: the window keeps the key and says "Press Apply again to try once more. Nothing is applied twice." It does NOT say "Nothing was changed", because a 5xx or a dropped answer is not proof either way; the same key is safe in both cases (a replay writes nothing and tells nobody twice). The class teacher's window is unchanged: moves plus `notify_families: true`, never `leavers` or `graduates`. The Supabase window (`PromoteClass.tsx`) is untouched and sends its notices its own way. **Deploy order: the API with migration 149 (#546) must be live before a web build that sends `notify_families`.** Tested in `packages/shared/src/promotion.test.ts`, `api/setupApi.test.ts`, `apps/web/src/screens/admin/PromoteClassView.test.ts` and, in a real browser with the notices read back through the API as the learners who were told, `e2e/api/class-promotion.spec.ts` (3d); a guardian recipient is covered only by `apps/api/test/classes.promotionNotices.test.ts`.


## The roster read

`GET /v1/tenants/{tenantId}/classes/{classId}/promotion-roster` (operationId `getClassPromotionRoster`, tag `academics`; no migration). One call gives the Promote window everything it needs about ONE class, for the people who may promote it. It exists because the reads the window used before are scoped to what a person may see generally, not to what they may promote: `GET /classes` and `GET /class-memberships` show a teacher only the classes they teach, so a class teacher could not list next year's classes (other teachers' classes); `GET /learners` needs the People right, so an Academics-only administrator was refused; and the window read every active learner of the school page by page (about 1,200 learners) and filtered them to the class.

Response `200`:

```json
{ "promotion_roster": {
    "class": { "id", "name", "academic_year_id", "education_level", "form_level", "pathway", "stream", "room" },
    "current_academic_year_id": "<uuid> | null",
    "years": [{ "id", "label", "starts_on", "ends_on", "is_current" }],
    "targets": [{ "id", "name", "academic_year_id", "education_level", "form_level", "pathway", "stream", "room" }],
    "learners": [{ "id", "full_name", "admission_no" }],
    "truncated": false } }
```

- `class`: the class being promoted. `targets` use the same shape, so the screen's class model (`classGroupFromApi`) can be filled from either. Names and structure only: no class teacher, no timestamps, no school id.
- `years`: the academic years that START AFTER this class's year, earliest first (by start date, then id). `current_academic_year_id` is the school's current year, or `null`.
- `targets`: the ACTIVE classes of those years, in this school, by year, then `lower(name)`, then id. These are exactly the classes `POST .../promotion` accepts as a target ("an active class of a later academic year"); the write and the read build the rule from the same helpers in `src/modules/academics/promotion.ts` (`targetClassIsActiveSql`, `targetYearIsLaterSql`), and `test/classes.promotionRoster.test.ts` ("the read and the promotion call agree") sends every class of the database to the write and checks that it accepts exactly the listed ones.
- `learners`: the ACTIVE, not archived learners who hold an ACTIVE membership in THIS class, by `lower(full_name)`, then id: the learners the write accepts (same fragment). `full_name` and `admission_no` only: no gender, date of birth, boarding, health, guardian, contact or fee data. A learner archived while still holding an open membership, a learner whose membership ended and a learner of another class or school are not listed.
- `truncated`: `true` when more than 500 learners, 500 target classes or 100 years exist; the lists then hold the first ones only. There is no paging (a call cannot name more than 500 learners anyway, so a class that large cannot be promoted in one call; the window should say so and not offer Apply).

**Who may read it:** exactly who may promote the class, by the same function (`authorisePromotion`, called before anything else is read): a holder of `resource.academics.write`, or the class teacher of THIS class (the linked, active staff record recorded as the class teacher of this active class, with `resource.teaching.read`). The People right is not needed (an Academics-only administrator can call it); a teaching assignment alone does not count (that teacher is refused, as on the write); neither does being the class teacher of another class. Everyone else (a plain teacher, a parent, a learner, a driver, another school's member) gets the same audited 403 (`rbac.permission.denied` for `resource.academics.write`), whether the class exists or not and whatever state it is in: a refused caller never learns that a class is archived or missing.

| Status | When |
|---|---|
| 200 | the roster |
| 400 | `classId` is not a uuid; the class is archived (the write's sentence: "The class is archived, so it has no learners to promote") |
| 401 | no or an invalid sign-in |
| 403 | not an Academics holder and not the class teacher of this class; another school's member |
| 404 | the class is not in this school (an unknown id and another school's id look the same) |

**Audit:** the way the other roster reads are audited (`GET /me/teaching/learners`, `GET /class-memberships`, `GET /learners`): a refusal is written to the audit log, an answered read writes nothing. The read-audited events of the repo (`*.viewed`) are for health records and the visitor log, not rosters. **Locks:** none; it reads, writes nothing and is not part of a transaction with the write, so the window can show a roster that is stale by the time Apply is pressed; the write's 409 ("reload the class") is the answer to that, as before.

## What the web half needs

- **Done on the web (5 Dec 2026, `apiFetchPromotionRosterRead` in `packages/shared/src/api/setupApi.ts`, mapped by `promotionWindowFromRoster`):** the Promote window reads the class with this ONE call, instead of `listClasses`, `listAcademicYears`, the class's memberships and the page-by-page learner list (`apiFetchPromotionRoster` and `apiFetchPromotionTargets`, which stay in `setupApi.ts` with their tests but are no longer used by the window). It works for a class teacher on their own class and for an Academics-only administrator. `truncated` shows the window's plain "cannot be promoted from here" notice and no Apply. With no `targets` (no later year, or no active class in one) the notice that names **Set up next year** stays as it is.
- A function such as `apiPromoteClass(tenantId, classId, { moves, leavers }, idempotencyKey)` in `packages/shared/src/api/` (the setup API file), with `moveLearnersToClass`, `markLearnersLeft` and `fetchPromotionRoster` taking their API path, and `setupCapabilities().promoteClass` true on the API (done in the web half). The generated type is already in `schema.d.ts`.
- The screen sends ONE call for the class: movers grouped by target class, Graduating rows as `graduates` and Leaving rows as `leavers` (done on the web, 5 Dec 2026: `ApiPromotionInput` and `apiPromoteClass` send `graduates`, and leave it out when nobody graduates). Make a new `Idempotency-Key` per click of Apply and keep it for a retry.
- The roster: `learners` of `GET .../promotion-roster` (see "The roster read"; before it existed: `GET /class-memberships?classId=&active=true` and the learners' names from the learner read). Only learners the API lists are sent.
- The targets: `years` and `targets` of the same read, which already hold only active classes whose academic year starts after this class's year (before it existed: `GET /academic-years`, `GET /classes?academicYearId=`). If the school has no later year or no classes in it yet, say so and name the Classes page's "Set up next year" button, which makes them: the call cannot run without them. Default target: the next form level in the next year, the same stream first. "Set up next year" proposes next year's class for the year-group above each class AND, where nothing else makes it, the same year-group again (the entry year-group, "New intake", and a stream or pathway with no counterpart below, "For learners who repeat"), so Repeat has a class to find at every year-group (web only, 5 Dec 2026; `docs/web-on-api/setup-classes-subjects.md`).
- "Repeat" is a choice of a class of the next year, or "leave in this class" (not named). Do not send the source class as a target. (Done on the web, 5 Dec 2026: "Repeat — same year-group next year" is the class of the SAME year-group in the earliest later year, the same stream first, disabled with a reason when there is none; `repeatTargetFor` in `packages/shared/src/promotion.ts`.)
- Errors: 409 means reload the class (someone moved or archived a learner meanwhile); 400 reaches the person in the API's words; 403 on leavers or graduates means the person lacks the People right (a class teacher too, until the owner answers question 1's remaining part).
- **Done on the web (5 Dec 2026):** a class teacher reaches Promote for their own class from **My classes** (`teacher/classes`, API build, a Promote button on a row whose role badge is "Class teacher"; none for a subject teacher). The window needs no class list from the page: the roster read supplies the targets. The window reads the person's own permission list (`GET /v1/rbac/permissions`; unreadable counts as no) and, without `resource.learner.write` (a class teacher by default, and an Academics-only administrator), offers no Graduating or Leaving, says "Graduating and leaving are done by the school office.", defaults the top of the school to Stay, and never sends `graduates` or `leavers`. When the owner sets `CLASS_TEACHER_NEEDS_LEARNER_RIGHT_TO_TAKE_OFF_ROLL` to `false`, the window must stop hiding the two choices for a class teacher of the class (today it hides them for everyone without the People right, a class teacher included): that is one line in `PromoteClassOnApi.tsx` plus the read it makes.
- **Done on the web (6 Dec 2026):** the notices are on the API (the window always sends `notify_families: true`, see "Family notices"; `fetchGuardianProfileIds` and `sendInAppNotices` are not needed), and the toast says how many were sent. Not on the API, so keep them off or build them separately: the exam-mean button (`fetchLatestExamMeans`), and the setup checklist step "Roll learners forward" stays behind the same flag.
- Wording: after Apply, "N moved up, N taken off the roll". Say once, plainly, that the current academic year is changed separately.

## Owner questions (nothing here is decided; each default is the safe one)

1. **Who may promote.** ANSWERED 5 Dec 2026: the class teacher of a class may promote their own class (built, see "Permission"). Default for the Academics right is unchanged (and the People right too to take learners off the roll). STILL OPEN: may a class teacher also take learners off the roll (leavers and graduates) without the People right? The safe default, refuse, is in force until the owner answers; it is one constant.
2. **Fee balances.** Default: nothing happens. A learner's unpaid invoices stay with the learner, and the next billing run reads the learner's open membership in the term's year (`billTerm`), so a promoted learner is billed by the new class's level in the new year's terms, and a learner with no class in that year is not billed the fee items set for one form level. Should a learner with a balance be blocked, or warned about, or kept from being a leaver?
3. **Undo.** Default: none. A mistake is mended learner by learner (`POST /class-memberships/{id}/archive` and a new placement; `POST /learners/{id}/restore` brings a leaver back, but not into a class). Should there be an undo for a whole promotion?
4. **Moves inside one year.** Default: refused (a target must be in a later year). Moving learners between streams of the same year is the single-learner placement for now. Should this call do that too?
5. **When to promote.** The call does not touch the current academic year. A promoted learner has no membership in the current year's classes until that year is current, so between promoting and switching the year, teacher rosters and a parent's view of the child's class show nothing for them. Promote when the new year is about to start, or switch the year first? That is a school routine to settle, or a rule for the screen.
6. **Graduating or leaving.** ANSWERED 5 Dec 2026: yes, store it (leaving certificates, an alumni list). Built: `graduates` (reason `graduated`) beside `leavers` (reason `left`), `learners.departure_reason` (migration 148), shown on the learner read and cleared by a restore. The web's Promote window sends Graduating rows as `graduates` and Leaving rows as `leavers` (5 Dec 2026), and says graduating and leaving apart. Not built: an alumni list or a filter on the reason, a leaving certificate, and a reason on `POST /learners/{id}/archive`.
7. **Notices to guardians.** ANSWERED 5 Dec 2026: send the same notices as Supabase, in the same words. Built (migration 149, `notify_families`, see "Family notices"). Still the owner's call: push as well (Supabase sent none; the behaviour notices send none), and whether a repeat should be an explicit choice on the call instead of read from the classes.
8. **Repeaters.** ANSWERED 5 Dec 2026: yes, add it. The model has no "stay in this class" because a class is one year, so a repeater goes to a class of the next year of the same year-group. Built on the web as a "Repeat" choice per learner (no API change: it is an ordinary move). Not built: a mark on the roll that says the learner is repeating.
