# Report cards: options, comments, draft then send, and family subject rows (W2.9, W2.10, W2.11)

Design note for three slices of `docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md` (section 6). **W2.9 is built** (migration 153, this
change). W2.10 and W2.11 are written down as a shape only: nothing of them is built, and nothing here changes what a school has.
The controls behind them are `ReportCards.selectExamsAndOptions` and `ReportCards.comments` (W2.9), `ReportCards.draftWorkflow`
(W2.10), and `Parent.reportCardPdf` and `Student.reportCardPdf` (W2.11) in `packages/shared/src/capabilities.ts`.

## 1. What Supabase offers (from `packages/shared/src/reportCards.ts` and `screens/admin/ReportCards.tsx`)

| Option | Default | What it changes on the card |
|---|---|---|
| Exams that count (`examIds`) | every exam with results out | One column per exam. Subject averages, grades, the class mean and the position use only these. An exam of another term is refused. Only marks published to the class count. |
| Position (`showPosition`) | on for 8-4-4, off for CBC | `summary.position` and `ranked`, on the whole-percent mean. Ties share a place and the next place is skipped. A learner who sat nothing is not ranked. |
| Attendance (`showAttendance`) | on | `attendance {present, days}` in the school's counting mode, both registers, early sign-outs applied. |
| Fees (`showFees`) | off | `fees {billedCents, paidCents}` for the term. |
| Clubs and achievements (`showActivities`) | on | `activities`: clubs with the learner's role, and the term's achievements. |
| Next term begins | none | A date printed on the card. |
| Class teacher's comment | none | Up to 600 characters. The class teacher or the office until the card is sent. The office may correct it afterwards (audited, without the words). |
| Principal's comment | none | Up to 600 characters. The office only. |

CBE results always go on the card, and CBC classes also carry core competencies. "Suggest missing comments" is a pure client
function. Bloom drafting is G3 (the Bloom contract), not here.

## 2. W2.9 as built (migration 153, no definer function)

### The request

`POST /v1/tenants/{tenantId}/report-cards` keeps its three required fields (`term_id`, `class_id`, `grading_scheme_id`) and gains
two optional ones. **A call with only the three is byte for byte what it was**: the `figures` keys and the audit detail are
unchanged (a test pins both).

- `assessment_ids`: 0 to 100 ids, none repeated. Each must be a published, un-archived assessment of that school, class and term;
  otherwise 400. An empty list puts no marks on the card. Left out, every published assessment of the class and term counts, as
  today.
- `options`: `show_position`, `show_attendance`, `show_fees`, `next_term_begins` (`YYYY-MM-DD`). A key left out is off: the server
  has no defaults of its own, the screen sends what the person chose. `show_activities` is refused for now (section 5).
  `show_attendance` also needs `resource.attendance.read` and `show_fees` also needs `resource.finance.read`, so a card never
  carries a figure that its maker cannot read.

### The new sections of `figures` (appended after `competencies`)

- `position`: `{method: "mean_of_subject_percent", ranked, learners: [{learner_id, mean_percent, position}]}`. The mean is the whole
  percent of score over maximum per subject, then the mean of those, ranked with `RANK()` (ties share a place, the next is skipped).
- `attendance`: `{mode, learners: [{learner_id, present, days}]}`, from the existing `attendance_counted_page` (the school's
  counting mode, both registers).
- `fees`: `{currency: "KES", learners: [{learner_id, billed_minor, paid_minor}]}`, the learner's live invoice for the term.
- `next_term_begins`: `"YYYY-MM-DD"`.
- `comments`: copied in at publish time from the table below. The key is absent when the class has none.

### Comments

Table `report_card_comments`, one row per school, term, class and learner. Texts `teacher_comment` and `principal_comment`, each
NULL or 1 to 600 characters (trimmed). Forced row-level security with the `figbloom_app` tenant policy and the owner-only PUBLIC
policy. Grants: SELECT and INSERT, and a column-level UPDATE on the two texts, `updated_by` and `updated_at`. **No DELETE**: clearing
sets the text to NULL.

Routes (all under `/v1/tenants/{tenantId}`):

- `GET /report-card-comments?classId=&termId=` (`listReportCardComments`), paged. Each item carries `on_published_card`: `null` =
  nothing published for the class and term yet, `true` = the newest publication holds these texts, `false` = changed since.
  Reading needs `resource.academics.read`, or being a teacher of that class.
- `PUT /report-card-comments` (`saveReportCardComments`): up to 200 learners, all or nothing. A blank or null text clears it, and a
  field left out keeps its value.
- `DELETE /report-card-comments?classId=&termId=` (`clearReportCardComments`): clears the texts the caller may change and returns
  `{cleared}`.

Who may write: **no new right.** `resource.academics.write` writes both texts. The class teacher (`resource.teaching.read` plus
`userIsClassTeacher`, the same test class promotion uses) writes `teacher_comment` only; naming `principal_comment` gives 403.

Refusals: a learner who is not an active member of the class (400), a text over 600 characters (400), and the class teacher after a
publication of that class and term (409). The office may still correct a comment after publishing: it reaches families with the next
publication, and the list shows `on_published_card: false`.

Audit: `academics.report_card_comments.saved` and `.cleared`, with counts and field names only, **never a word of a comment**. Saving
what is already stored writes no event. The publish event gains `sections`, `assessmentsChosen` and `commentCount` only for a call
that uses a new field or finds a comment.

### How a comment reaches the card

It is copied into `figures.comments` at publish time, exactly as marks are. A later edit to the table never rewrites a published
card: the publication table is insert-only, so a family holds exactly what was issued.

## 3. W2.10, draft then send (shape only, not built)

- N11 is decided: withdraw is **not** built. Corrections only.
- A later migration (156 or higher) adds `report_card_publications.status` (`'draft'` or `'sent'`, default `'sent'`, so every existing
  row and call is unchanged), plus `sent_at` and `sent_by`, with a column-level UPDATE grant like `assessments` has.
- `POST /report-cards` gains `mode: "draft" | "send"` (default `send`). Families and the overview count see only `status = 'sent'`.
- `POST /report-cards/{id}/send`: draft to sent, one way, audited. Staff see the newest draft; families see the newest sent publication
  (today's rule).
- A correction is "prepare a new draft from the current comments and marks, then send it". The class teacher's comment lock then means
  "a SENT publication exists", so a draft does not lock them out. That is a one-query change in `classCardsPublished`.

## 4. W2.11, subject rows for the family PDF (shape only, not built)

- The snapshot holds no subject rows, and a family cannot compute them (classmates' marks are hidden). So they are written at publish
  time: `figures.subjects = {learners: [{learner_id, subjects: [{subject_id, name, code, scores: [{assessment_id, title, percent}],
  average, grade, class_mean}]}]}`, an additive key on every new publication.
- Cards published before that carry no `subjects`, and the family read falls back to what it returns today.
- The family read (`GET .../me/children/{learnerId}/report-cards`) adds, for the child only: `exams`, `subjects`,
  `position {position, ranked}`, `attendance`, `fees`, `next_term_begins`, `teacher_comment`, `principal_comment`. One test per section
  proves nothing about another learner is returned.
- The web draws the PDF from this read (`reportCardPdf.ts`).

## 5. What the API cannot keep from Supabase, and why

| Supabase | API | Why |
|---|---|---|
| Clubs and achievements on the card | not offered (`show_activities` is refused) | The API has clubs and members but no events or achievements (W2.22). |
| One stored card per learner, with name, admission number, logo and accent inside `data` | One class-level snapshot per publication, learner ids only | The API's publication model (migration 030). The web joins names from the roster. |
| Per-card send and withdraw | W2.10: draft then send for a class, no withdraw | N11, and "a publication is final". |
| The office's comment edit changes the card in place | The edit reaches families on the next publication | The publication table is insert-only. |
| Exam columns in the order the exams went out | Assessments sorted by id | No publication order is stored on the API. |
| One card per learner per term | Several publications per class and term; the newest is current | Existing API behaviour; it is how a correction works. |
| Signatures on the card | G1 | Owner decision N1 pending. |
| Bloom-drafted comments | G3 | Bloom contract v2. |

## 6. Open questions for the owner

1. **Clubs only?** Should `show_activities` be offered with clubs alone (no achievements), or stay hidden until W2.22? Today the
   request refuses it.
2. **Office comment edit after publishing.** Built as on Supabase (allowed, audited, reaches families with the next publication). Or
   refuse everyone once a card is published?
3. **Next-term date.** No check that it falls after the term ends, which matches Supabase. Add one?
