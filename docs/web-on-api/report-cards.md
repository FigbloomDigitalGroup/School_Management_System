# Report cards and competency ratings

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

Two pages: `admin/report-cards` and `teacher/report-cards` (one screen, `screens/admin/ReportCards.tsx`).

## Report cards: what the API build offers and what it does not

`reportCardsCapabilities()` in `packages/shared/src/capabilities.ts` hides controls the API does not back (`admin/report-cards` and `teacher/report-cards`), and the shared functions behind them throw `NotOnApiError`. Since W2.9 (`apps/api/docs/REPORT-CARDS-OPTIONS.md`, migration 153) the exam choice, the options and the comments are on:

| Control | On the API build | How |
|---|---|---|
| Choose which exams count | On (`selectExamsAndOptions`) | `POST /report-cards` takes `assessment_ids`. An API assessment is one class and one subject, so the screen's "exam" is every assessment of the class that shares a title (`fetchTermExams(termId, classId)`); choosing it sends the ids of its published assessments. A draft, closed or archived assessment cannot count. |
| Position, attendance, fees, next-term date | On | `options` `{show_position, show_attendance, show_fees, next_term_begins}`. Attendance and fees are offered only to someone with `resource.attendance.read` / `resource.finance.read`. The card read back shows only the sections the publisher chose. |
| Clubs and achievements | Off (`activitiesOption`) | The API refuses `show_activities` (it has clubs and members but no events or achievements, W2.22). Never sent. |
| Class teacher's and principal's comments | On (`comments`) | `GET`/`PUT /report-card-comments`. One dialog per class lists the roster, so comments can be written before the class is published; the office writes both texts, a class teacher the class teacher's text only (their request carries no `principal_comment`). After a publication the class teacher's boxes are read only (the API answers 409) and the office may still change a comment: it reaches families with the next publication, and the screen says so for a comment with `on_published_card === false`. |
| "Suggest missing comments" | Client only, inside the dialog | Needs a card for the learner's grade, so it offers nothing for a learner of a class not yet published. Nothing is saved until Save. |
| Draft state, "Send to families", and "Withdraw all" | Off (`draftWorkflow`) | `POST /report-cards` publishes immediately; W2.10 is the draft design. |
| Signing report cards and printing signatures on PDFs | Off | Document signatures wait on C12 (`FIG-1880`). |
| "Draft comments with Bloom" (AI helper) | Off | Calls a Supabase edge function (G3, Bloom contract v2). |

How the model is mapped (`packages/shared/src/api/reportCardsApi.ts`):

- `fetchClassReportCards` reads `GET /v1/tenants/{tenantId}/report-cards?termId=&classId=` (ordered newest first), takes the latest snapshot, and hydrates one `StoredReportCard` per learner from its `figures` (plus assessment marks, CBE results, competency ratings, and since W2.9 the sections `position`, `attendance`, `fees` and `next_term_begins`) so the table and client-side PDF downloads (`Results sheet (PDF)`, `All report cards (PDF)`, and per-learner `PDF`) work. The columns are one per exam (the assessments of the class that share a title), each score a percentage of its own maximum. Position, attendance, fees and the date come from the snapshot only: a section the publisher did not choose is empty, so a KCSE class no longer shows a position worked out in the browser. It also reads `GET /report-card-comments` (all pages) and fills `teacherComment`, `principalComment` and `onPublishedCard` on each card (a refused read leaves them empty).
- `apiPublishClassReportCard(tenantId, termId, classId, choice?)` posts the three-field body when no choice is given (older callers), and with one sends `assessment_ids` and `options` in snake_case without `show_activities`. Refusals are worded plainly (403 "Only staff with Academics access can publish report cards...", 400 for an exam no longer published, 404).
- `apiSaveReportCardComments` sends only the fields named (trimmed, a blank as `null`), refuses over 600 characters before sending, and splits more than 200 learners into requests of 200 (each all or nothing). Refusals: 403 "Only the class teacher of this class or the school office can write these comments...", 409 "The report cards of this class have already been published, so only the school office can change a comment now...", 400 for a learner no longer in the class.
- `saveCompetencyRating` tracks the rating's `id` and `row_version` so updates send the optimistic concurrency version the API requires, and so a clear can address the row (see below).
- **Clearing a rating (W1.10c, `ReportCards.clearCompetencyRating` is on for the API build).** Tapping the chosen level again calls `DELETE /v1/tenants/{tenantId}/competency-ratings/{ratingId}?row_version=` (`apps/api/docs/COMPETENCY-RATINGS.md`). The server keeps the row and marks it cleared (nothing is deleted), so the rating leaves the list, the report-card builder and the reporting count. The id and version come from the list the screen loaded (or one read of the learner's ratings when neither is cached); both are dropped after a clear, and rating the item again sends no `row_version`. Already cleared (`cleared: false`) counts as done; nothing rated sends nothing. Refusals are worded plainly: no Academics access ("Only staff with Academics access can change ratings on the new system."), a stale version ("This rating changed since you opened it. Reload to see the current rating.") and a missing rating ("That rating was not found. Reload to see the current ratings."). After any refusal on the API the screen puts the learner's level back and reads the class's ratings again, so it shows what is stored now. Who can use it is the same as rating: `resource.academics.write` gates both, and the screen already puts the whole panel in read-only (`apiCanWriteCompetencyRatings`) for anyone without it, so no one is offered a tap that always fails.
- A report card that was already published keeps the ratings it was published with; a clear shows on the next card published for the class and term (the API does not refuse a clear after publishing, as rating does not either).
- **Plain teacher (OD-2) scope:** a plain teacher can read `/classes`, `/report-cards`, `/assessments`, `/assessments/{id}/marks`, and `/competency-ratings` for classes they teach, but gets 403 on `/academic-terms`, `/academic-years`, `/learners`, `/subjects`, and `POST /competency-ratings`. `fetchReportCardSetup` discovers terms from existing published report cards when `/academic-terms` returns 403, `fetchClassReportCards` degrades gracefully without learner names if `/learners` returns 403, and `CompetencyRatings` renders read-only when the caller lacks `resource.academics.write`.

## Where the code is

- `packages/shared/src/api/reportCardsApi.ts`: the API side of `reportCards.ts` and `competencies.ts` (`admin/report-cards` and `teacher/report-cards`).

## API findings: report cards and competency ratings (numbered 45 and 46 so that no other slice shares a number)

45. **Report cards are class-level published snapshots, with no draft or withdraw (and, since W2.9, options and comments).**
    `POST /v1/tenants/{tenantId}/report-cards` publishes immediately with no draft/withdraw workflow (W2.10 is the design), and
    `figures` holds no learner names. Comments exist since W2.9 (`GET`/`PUT /report-card-comments`) and are copied onto the card
    at publish time. For a plain teacher (OD-2), `GET /report-cards` works for taught classes, but `GET /academic-terms` and
    `GET /learners` return 403, so a plain teacher cannot pick terms that have no published report cards yet and sees fallback
    learner labels instead of full names.
45a. **A comment that was cleared after publishing leaves no trace in `GET /report-card-comments`.** The list returns only
    learners with at least one text, so when the office clears a comment the newest card still holds, the row disappears and
    `on_published_card` can never say `false`: the screen cannot tell the office that the cleared comment still reaches families
    until the next publication. (Changing a text works: that row stays and says `false`.)
45b. **A class teacher is refused with 409 even for a save that changes nothing, and a subject teacher who is not the class teacher
    sees the Comments panel and is refused with 403 on save.** The teacher page lists the classes a teacher teaches, not only the
    ones they lead, and the API has no read that says "class teacher of this class" apart from the class's own staff field.
45c. **`closed` assessments cannot count on a card.** `POST /report-cards` takes only `status = 'published'`, so a teacher who closes an
    exam after publishing marks takes it off the next card; the screen shows it as "(no results out)".
46. **Competency ratings require `resource.academics.write` to rate or clear.** `POST` and `DELETE` (W1.10c, #475) both
    need it, so a plain class teacher can view ratings for their taught classes (`GET` is OD-2 scoped) but cannot rate or
    clear them on the API yet. (A clear used to be impossible: there was no `DELETE`; it is now a "cleared" mark on the row,
    not a removal.)
