# Class promotion (W2.15, `Setup.promoteClass`)

Status: API merged (#533), tested on a disposable database, no migration. The web half (the Promote screen on the API build, `Setup.promoteClass` switched on) is built on `feature/web-class-promotion-w215`: see `docs/web-on-api/setup-classes-subjects.md`, "Promoting a class". The web makes a later year's classes with the Classes page's **Set up next year** (`docs/web-on-api/setup-classes-subjects.md`, "Where next year's classes come from"): the year without making it current, then the classes, all through routes that already exist, so Promote has somewhere to move learners. Roadmap row: `docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, section 6, W2.15.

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
- a **leaver** is archived, exactly as `POST /learners/{id}/archive` does it (the learner row, and every membership still open);
- a learner who is not named stays in the class, untouched.

If anything is refused, nothing changes.

## Differences

| | Supabase | API |
|---|---|---|
| Atomic | No (three writes) | Yes, one transaction |
| Target class | Any other class | Only an active class of a LATER academic year than this class |
| Repeat | A row that stays in the class | Not a thing: leave the learner out of the call, or move them to a class of the next year (usually the same level) |
| Graduating / Leaving | Both set `active = false` | Both are `leavers`: archived, with the archive stamp. The reason is not stored |
| Old membership | The learner's `class_id` is overwritten | Ended and kept as history |
| Notices to guardians | Sent by the screen | Not part of this call |
| Exam-mean button | On the screen | Not part of this call (`fetchLatestExamMeans` has no API read) |
| Learners per call | Not limited | 500 |

## The route

`POST /v1/tenants/{tenantId}/classes/{classId}/promotion` (operationId `promoteSchoolClass`, tag `academics`).

Body (every list optional, but something must be named; unknown fields are refused):

```json
{
  "moves": [{ "to_class_id": "<uuid>", "learner_ids": ["<uuid>", "..."] }],
  "leavers": ["<uuid>", "..."]
}
```

Response `200`: `{ "promotion": { "promotion_id", "class_id", "moved", "left", "destinations": [{ "class_id", "count" }] } }`. `destinations` is in the order of the request. The response holds counts, never a learner.

**Permission:** `resource.academics.write` (the right that guards `class-memberships` writes), and also `resource.learner.write` when `leavers` is not empty (archiving a learner needs it). The permission check comes before the body is read, so a refused caller gets 403 whatever they send. The class teacher has neither right and cannot promote their own class.

**Limits:** at most 500 learners in one call (movers and leavers together), at most 50 target classes, each learner and each target class named once (ids compare in lower case). The body stays far under the API's 64 KiB limit.

**Errors** (every refusal rolls the whole call back):

| Status | When |
|---|---|
| 400 | a target class is unknown, in another school, archived, or not in a later academic year than this class (the same sentence for the first three); the class is archived; nothing named; a learner or a target class named twice; over a limit; a malformed id or unknown field |
| 403 | missing `resource.academics.write`, or missing `resource.learner.write` with leavers; another school's member |
| 404 | the class is not in this school (an unknown id and another school's id look the same) |
| 409 | a learner named is not an active member of this class. An unknown id, another school's learner, a learner who already moved, one who left and one who is archived all get the same sentence, so ids cannot be probed. Or a learner already has a class in the year they would move to |
| 422 | the `Idempotency-Key` was used with a different request |

**Idempotency:** optional `Idempotency-Key` (API-CONVENTIONS.md). The same key and body again answers `200` with the first answer and `Idempotent-Replayed: true` and changes nothing. A promotion has no row of its own, and the API cannot read the audit table, so a replay is answered from the request itself (an all-or-nothing call always did exactly what it said). Without a key, a repeated call is refused with 409 because the learners have moved.

**Audit:** one event, `academics.class.promoted` (classified `provisioning`, worded "Class promoted" in the school audit log), with `promotionId`, `classId`, `moved`, `left` and the target class ids with counts. Never a learner's id or name.

**Locks:** the class being promoted is locked (`FOR UPDATE`, as `archiveClass`), each target class `FOR SHARE` (so it cannot be archived while learners are placed in it), the learner rows in id order (the order `archiveLearner` takes them in). Years only move forward, so two promotions cannot wait on each other in a circle.

**Not done by this call:** the current academic year is not changed; fees and invoices, the timetable, teaching assignments, class teachers and attendance history are not touched; no notice is sent.

## What the web half needs

- A function such as `apiPromoteClass(tenantId, classId, { moves, leavers }, idempotencyKey)` in `packages/shared/src/api/` (the setup API file), with `moveLearnersToClass`, `markLearnersLeft` and `fetchPromotionRoster` taking their API path, and `setupCapabilities().promoteClass` true on the API (done in the web half). The generated type is already in `schema.d.ts`.
- The screen sends ONE call for the class: movers grouped by target class, Graduating and Leaving rows as `leavers`. Make a new `Idempotency-Key` per click of Apply and keep it for a retry.
- The roster: `GET /class-memberships?classId=&active=true` (paged) and the learners' names from the learner read; only learners the API lists are sent.
- The targets: only active classes whose academic year starts after this class's year (`GET /academic-years`, `GET /classes?academicYearId=`). If the school has no later year or no classes in it yet, say so and name the Classes page's "Set up next year" button, which makes them: the call cannot run without them. Default target: the next form level in the next year, the same stream first.
- "Repeat" must become a choice of a class of the next year, or "leave in this class" (not named). Do not send the source class as a target.
- Errors: 409 means reload the class (someone moved or archived a learner meanwhile); 400 reaches the person in the API's words; 403 on leavers means the person lacks the People right.
- Not on the API, so keep them off or build them separately: the exam-mean button (`fetchLatestExamMeans`), the notices (`fetchGuardianProfileIds`, `sendInAppNotices`), and the setup checklist step "Roll learners forward" stays behind the same flag.
- Wording: after Apply, "N moved up, N taken off the roll". Say once, plainly, that the current academic year is changed separately.

## Owner questions (nothing here is decided; each default is the safe one)

1. **Who may promote.** Default: the Academics right, and the People right too to take learners off the roll. A class teacher cannot promote their own class. Should they?
2. **Fee balances.** Default: nothing happens. A learner's unpaid invoices stay with the learner, and the next billing run reads the learner's open membership in the term's year (`billTerm`), so a promoted learner is billed by the new class's level in the new year's terms, and a learner with no class in that year is not billed the fee items set for one form level. Should a learner with a balance be blocked, or warned about, or kept from being a leaver?
3. **Undo.** Default: none. A mistake is mended learner by learner (`POST /class-memberships/{id}/archive` and a new placement; `POST /learners/{id}/restore` brings a leaver back, but not into a class). Should there be an undo for a whole promotion?
4. **Moves inside one year.** Default: refused (a target must be in a later year). Moving learners between streams of the same year is the single-learner placement for now. Should this call do that too?
5. **When to promote.** The call does not touch the current academic year. A promoted learner has no membership in the current year's classes until that year is current, so between promoting and switching the year, teacher rosters and a parent's view of the child's class show nothing for them. Promote when the new year is about to start, or switch the year first? That is a school routine to settle, or a rule for the screen.
6. **Graduating or leaving.** Both are archived, as on Supabase; the reason is not stored. Does the school need it (leaving certificates, an alumni list)?
7. **Notices to guardians.** Supabase sends one per learner. Should the API send them, and in which words?
8. **Repeaters.** The model has no "stay in this class" because a class is one year. Repeaters go to a class of the next year (same level). Is that how the school wants repeaters to read on the roll?
