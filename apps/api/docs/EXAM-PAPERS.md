# Online exam paper editing and archive (W1.3)

W1.3 extends the existing online exam paper routes. It does not delete a paper or change the attempt and mark records.

- Migration 128 adds `online_exam_papers.archived_at` and allows column-scoped updates to `title`, `max_score`, `questions`, and `archived_at`. Existing `published_at` behavior and grants remain unchanged.
- `PATCH /v1/tenants/{tenantId}/online-exam-papers/{paperId}` edits title, score ceiling, and question set. Score ceiling and questions become immutable after the first attempt so saved answers, automatic marks, and existing score meaning stay stable; title remains editable.
- `POST .../{paperId}/archive` is idempotent, retains the paper, hides it from school, teacher, and learner lists, prevents publishing and new attempts, and leaves existing in-progress attempts finishable.
- Lifecycle audit events contain only the paper id and changed field names, not question text or answer keys. DELETE stays revoked.

## Who may write

**Who may write (teacher writes, owner decision of 3 Dec 2026).** A holder of `resource.academics.write` may write anything, as before. A teacher
without it (a holder of `resource.teaching.read`) may also write, but only for a class **and** subject they hold an **active teaching assignment** for:
their linked, active staff record, an active assignment, an active class (`teacherAssignedToClassSubject`, `src/modules/academics/teaching.ts`; checked by
`authoriseContentWrite`, `src/http/routeKit.ts`). Being only the class teacher, with no assignment for the subject, does not count. For a change to an existing
item the item's current class and subject must pass, and the new ones when the change moves it. That covers create, edit, publish and archive of an online paper. Publishing a paper makes it visible to the class's learners, so it is the assigned teacher's call for their own paper; publishing exam MARKS and report cards still needs `resource.academics.write`. Everyone else (a parent, a student, a driver, a teacher
with no assignment, another teacher's item, a missing id, another school's teacher) gets the same audited 403 as before, so ids cannot be probed. The permission
annotation in the OpenAPI file stays `resource.academics.write` (as on the marks route); the operation descriptions state the teacher rule. Tests:
`test/teacher.contentWrites.test.ts`.

# W2.12 and W2.13: paper fields, the window, the assessment link, and the attempts design

Migration `156_exam_paper_fields.sql` (W2.12, built). W2.13 (attempts list, marking, release, extensions, excusals, learner score, parent read) is **designed here and not built**: it lives in the same modules (`modules/academics/higherEd.ts`, `modules/student/exams.ts`, a family read in `modules/family/academics.ts`), so what W2.12 added is shaped for it.

## 1. What Supabase offers today (`supabase/migrations/20261025030000_exam_papers.sql`, `20261030100000_exam_extensions.sql`; screen `apps/web/src/screens/teacher/ExamPapers.tsx`)

| Field | What it does for the learner |
|---|---|
| `kind` (`exam` or `assessment`, default `exam`) | A label only: "Exam" or "Test / CAT". Same engine either way. |
| `instructions` (at most 4000 characters, default empty) | Shown to the learner before and while they sit or read the paper. |
| `mode` (`online` default, or `read`) | `online`: timed questions sat in the app, choice questions marked automatically. `read`: the learner opens the paper (typed text or a PDF) and answers on paper, in class or at home; nothing is sat online ("This paper is read on screen, not sat online."). |
| `body` (`exam_paper_texts`, at most 50000 characters) | The typed text of a read-only paper. Kept apart from the paper so a family can see a title and a date without the content; the text is readable once the paper is published and has opened. |
| `file_path` / `file_name` | A PDF or image: the paper itself (read mode) or a reference sheet (online mode). **Files: F3, not built.** |
| `opens_at` (default now) / `closes_at` (null: never; must be after `opens_at`) | The window. A learner cannot start before it opens ("This paper hasn't opened yet.") or from the closing time on ("This paper has closed."). The closing time is also a hard stop for an attempt already running. |
| `duration_minutes` (1 to 600, online only; null: no limit beyond `closes_at`) | The time allowed once the learner starts. The attempt's deadline is the earlier of start + duration and `closes_at`. Answers arriving more than two minutes after the deadline are not taken (`SUBMIT_GRACE_MS`); Supabase then submits what was last saved, as of the deadline. |
| `exam_id` | The term exam the paper counts towards, so its scores can go into the Gradebook (`send_exam_scores_to_gradebook`: scaled to the exam's total, refused once those marks are published). Only checked to be of the same school. |
| `published_at`, `results_released_at` | Learners see a paper only when published. Results are shown to the learner and family only after the teacher releases them, and release is refused while a submitted script is unmarked (W2.13; N17). |
| Locks | After the first attempt: class, subject and mode cannot change, the paper cannot be unpublished, its questions cannot change. |
| Extensions (W2.13) | Per learner: extra minutes, a window of their own, a resit, "missed" and "excused". The deadline becomes `min(start + duration + extra, closes_at + extra)`. |

## 2. How the API takes them (W2.12, built)

Eight columns on `online_exam_papers` (no new table, so no new policy: the forced tenant policy of migration 032 covers them). Every one is optional or defaulted, so **a paper made today keeps working**: it reads back as `kind: "exam"`, `mode: "online"`, `instructions: ""`, no `opens_at`, `closes_at`, `duration_minutes` or `assessment_id`, and a learner sits it exactly as before (no window, no deadline, no limit; tested with an attempt backdated 400 days).

| Column | Rule |
|---|---|
| `kind` | `exam` (default) or `assessment`. |
| `mode` | `online` (default) or `read`. Cannot change after the first attempt (409, as content edits already do). |
| `instructions` | Trimmed, at most 4000 characters, default empty. |
| `body` | The typed text of a **read-only** paper: 1 to 50000 characters after trimming. A read-only paper needs it (400 if missing or blank, and it cannot be cleared); an online paper must not have one (400). When F3 builds file papers, "needs its text" becomes "needs its text or a file": the one place is `checkPaperShape` in `higherEd.ts`. |
| `opens_at` | null means open as soon as it is published (so a paper made before this change is unchanged). |
| `closes_at` | null means never closes. Must be after `opens_at` when both are set (400; also a CHECK). |
| `duration_minutes` | 1 to 600, whole minutes, **online papers only** (400 on a read-only paper; also a CHECK). |
| `assessment_id` | See section 4. |

A read-only paper has no online questions (400 if both; also a CHECK). The rules are checked on what the paper WILL be (the stored paper with the change laid over it), so a PATCH that sets only one end of the window is checked against the other end. All new fields are editable until archive; only `mode` (with questions and score ceiling) locks after the first attempt, as Supabase locks mode, class and subject. Changing the window or time allowed after attempts have started is allowed (as Supabase): in-progress attempts use the new values at their next save.

**Reads.** `OnlineExamPaper` (create, list, PATCH, archive, publish answers and the teacher list `GET /me/teaching/online-exam-papers`) now carries `kind`, `mode`, `instructions`, `has_body`, `opens_at`, `closes_at`, `duration_minutes`, `assessment_id`. The list never carries the body (`has_body` says one exists). New `GET /v1/tenants/{tenantId}/online-exam-papers/{paperId}` (`getOnlineExamPaper`) returns the paper plus `body`, for whoever may write it (the PATCH rule: `resource.academics.write`, or a teacher assigned to its class and subject; everyone else gets the same audited 403). It never returns the questions or the answer key (finding exam-papers-9 stays open: showing keys to staff is its own decision). The learner's list (`GET .../me/learner/online-exams`) carries `kind`, `mode`, `instructions`, `opens_at`, `closes_at`, `duration_minutes`, a `window_state` (`upcoming`, `open` or `closed`, judged by the database clock) and, on each attempt, a `deadline`. New `GET .../me/learner/online-exams/{paperId}` (`studentMyOnlineExam`) adds `body`: a read-only paper's text from the moment it opens (and after it closes); null before it opens and for an online paper. The attempt a learner starts or reads carries `deadline` and the paper's `instructions` and `duration_minutes`.

Audit: `academics.online_exam.updated` already records the changed field NAMES (never values), so a body or instruction edit leaves only its name. No new event type and no new column on the audit fixture.

## 3. Where the window, the duration and a closed paper are enforced

All in the learner path (`modules/student/exams.ts`), against the database's `now()` (carried in the paper row; pure rules in `modules/academics/examWindow.ts`). Every refusal is `409 conflict` with a machine-readable reason in `error.details[0].code`, so a client need not match the words.

| Act | Refused when | `details[0].code` and message |
|---|---|---|
| Start an attempt (`POST /online-exam-papers/{paperId}/attempts` as a learner) | the paper is `read` | `exam_read_only`: "This paper is read on screen, not sat online" |
| | now is before `opens_at` | `exam_not_open`: "This paper has not opened yet. It opens at <UTC time>" |
| | now is at or after `closes_at` | `exam_closed`: "This paper has closed" |
| | (existing) no questions, or the learner already has an attempt | 409 without a code, as before. A learner who already started is told so (open the attempt), not "closed": the window gates STARTING |
| Save answers (`PUT /me/learner/online-exam-attempts/{id}/answers`) | now is more than 120 seconds after the attempt's deadline | `exam_time_up`: "The time for this paper is up" |
| Submit (`POST /online-exam-attempts/{id}/submit` as a learner) | the same | `exam_time_up` |

The **deadline** is the earlier of the attempt's start (`online_exam_attempts.created_at`) plus `duration_minutes`, and `closes_at`; null when the paper has neither. The 120-second grace (`ATTEMPT_GRACE_SECONDS`) is Supabase's. An archived paper does not suspend the deadline: a learner part-way through an archived paper can finish only inside it. A refused save or submit changes nothing: the answers saved in time stay, the attempt stays `in_progress`, and W2.13 closes it (below).

**Not held to the window:** the office starting or submitting an attempt on a learner's behalf (`resource.academics.write`, with a score, for a paper sat on paper); an office start on a `read` paper is refused too (nothing to sit). Unpublished, archived and other-class papers are still 404 for a learner.

## 4. The link to an assessment (`assessment_id`)

A paper may name the assessment (the exam) its scores will go into. Rules, checked when the link is made (create, or PATCH with a different value; `null` clears it):

- **Who may link:** whoever may write the paper (`resource.academics.write`, or a teacher assigned to its class and subject). No extra right: a teacher assigned to that class and subject may already enter marks for its assessments, and the assessment must be of the paper's class and subject, so a teacher cannot link to, or write into, another class's exam.
- The assessment is of **this school** (the composite key `(assessment_id, tenant_id)` of migration 156 also refuses another school's row), the **same class and subject** as the paper, of kind **`exam`**, **not archived**, still a **draft** (a published or closed exam takes no new marks, so a link to it could never be used) and of the school's **current term** (the paper has no term of its own; Supabase's picker offers "this term's" exams). Another school's id and an unknown id give the same 400 and the same words; the state problems (archived, published, not the current term) are 409.
- Re-saving the same link is not re-checked (a later publication of the exam does not break the paper; W2.13's send refuses instead).
- W2.13 adds `scores_sent_at`; after it, changing or clearing the link is 409.

**What happens on release (design, W2.13):** nothing is written to the Gradebook. Release only shows results to learners and families (N17). Sending scores is a separate, explicit act (`POST .../scores-to-gradebook`), as in Supabase, because Gradebook marks have publication locks and corrections (OD-1) and an automatic write on release could fail or overwrite marks the teacher typed. See section 6.

## 5. What the API cannot keep from Supabase, and why

1. **A late submit is refused, not auto-submitted.** Supabase submits what was last saved, as of the deadline. A refused API request cannot also write, and the rule given for this slice is refusal. The attempt stays `in_progress` until W2.13's "close overdue" (below) submits it from its saved answers at its deadline, as Supabase's `exam_close_overdue` does when the teacher opens the scripts.
2. **`opens_at` defaults to null, not "now".** Null means "when published"; it keeps every older API paper working. A client that wants Supabase's behaviour sends `opens_at`.
3. **Files (F3).** A PDF or image paper and an online paper's reference sheet need file storage; not built. `mode: "read"` takes `body` now; a file mode adds to "needs its text" (section 2) and an owner type `exam_paper` link.
4. **Written questions (short, long) and model answers (W2.13).** The API still takes `mcq` and `true_false` with string answers; Supabase stores a choice as an option index.
5. **The size of a typed body.** The 50000-character limit is kept, but a request is limited to 64 KiB by the server: a body of 50000 mostly non-ASCII characters can exceed it (413). Ordinary English text fits.
6. **The link is stricter.** Supabase only checks the exam is of the same school (its exams are per term, for all classes); the API's assessments are per class, subject and term, so the link must match class, subject and current term.
7. **Integer marks.** Supabase writes `round(final_score * out_of / total)` (whole numbers). API marks are decimal; W2.13 scales exactly and rounds to two decimals (open question 3).

## 6. W2.13: the shape (NOT built)

Same modules; every write needs `authoriseContentWrite` (admin or the assigned teacher, the same audited 403 for everyone else); every new table has forced RLS and a `figbloom_app` policy; every new route is in OpenAPI, the permission matrix and `errors.inventory`.

- **Columns:** `online_exam_papers.results_released_at`, `scores_sent_at`; on `online_exam_attempts`: `question_marks jsonb`, `question_notes jsonb`, `feedback text` (column-level UPDATE grants); the per-script total stays in `attempt_marks` (migration 032, one row per attempt). Written questions extend `OnlineExamQuestion.kind` with `short` and `long` and a `model_answer`; the learner read never carries the key (the allowlist in `forLearner`).
- **Extensions and excusals:** a tenant table `online_exam_extensions (paper_id, learner_id, extra_minutes, opens_at, closes_at, status ('extended' | 'missed' | 'excused'))`, unique per paper and learner. `attemptDeadline` (`examWindow.ts`) gains an `extraMinutes` argument and `windowState` the learner's own window: `min(start + duration + extra, closes_at + extra)`, as Supabase. A learner who never started can be marked missed or excused; on send these become `mark_entries.absence` (W2.14), never a 0.
- **Routes (staff):** `GET /online-exam-papers/{paperId}/attempts` (keyset-paged: learner, status, started, submitted, deadline, auto score, final score, needs-marking; it first closes overdue attempts, submitting each from its saved answers at its deadline, audited); `GET .../attempts/{attemptId}` (the script: answers plus the questions WITH keys, staff only); `PUT .../attempts/{attemptId}/marks` (per-question marks, at most the question's points; notes; feedback); `POST .../release` with `{ release: boolean }` (refused while any submitted script is unmarked; withdraw allowed); `PUT`/`DELETE .../extensions/{learnerId}`; `POST .../scores-to-gradebook`.
- **Scores to the Gradebook:** refused with no `assessment_id` (409), an archived, published or closed assessment (409: withdraw or correct in the Gradebook), a script still unmarked, or a paper with no questions. Otherwise upserts one `mark_entries` row per marked learner of the paper's class (scaled to the assessment's `max_score`, two decimals; excused and missed become `absence`), through the existing marks code so row versions, the audit event and the OD-1 locks apply; sets `scores_sent_at`.
- **Learner score (N17):** a learner sees auto-marked or hand-marked results only AFTER release. Before release the attempt and the list carry no score (as today). After: the list row gains `result: { score, max_score, feedback }` and the attempt `result` with per-question marks and notes; never other learners' scripts and never the key. Withdrawing release hides them again.
- **Parent read:** `GET /me/children/{learnerId}/online-exams` (`resource.family.read`, the child-scope rule of the other family reads): published papers of the child's class with the window and the attempt's status, and a result only for a released paper; no questions, no key.
- **Locks W2.13 adds:** after `scores_sent_at`, `assessment_id`, `mode` and the questions are frozen; after release, marks change only by a withdrawn-and-re-released paper.

## 7. What the web half needs

- `packages/shared/src/api/examPapersApi.ts`: read the new fields (`kind`, `mode`, `instructions`, `opens_at`, `closes_at`, `duration_minutes`, `assessment_id`, `has_body`), send them from `createOnlineExamPaper` and `updateOnlineExamPaper` (`OnlinePaperChanges`), and a by-id read for the editor (`GET .../online-exam-papers/{paperId}`, for the body). Map `PaperInput.opensAt/closesAt/durationMinutes/examId/mode/body/instructions/kind`; `apiQuestionsFromDrafts` must send no questions for a read-only paper.
- The "Counts towards" picker on the API build lists the DRAFT exam-kind assessments of the chosen class and subject in the current term (`GET /v1/tenants/{tenantId}/assessments` with its class, subject and term filters, then filter `kind = exam`, `status = draft`, not archived); Supabase's `fetchCurrentTermExams` is per term, so the API variant takes the class and subject.
- `EXAM_PAPERS_ON_API` (`packages/shared/src/capabilities.ts`): turn `readMode`, `scheduling` and `examLink` on; correct their comments; `fileAttachments` stays off (F3), `writtenQuestions` and `scripts` stay off (W2.13). The editor's edit mode already fixes class and subject; mode is editable until a learner starts (409 otherwise).
- Student: `packages/shared/src/api/studentExamsApi.ts` maps the learner list, the new detail read, start, save and submit; the refusal reasons (`exam_not_open`, `exam_closed`, `exam_time_up`, `exam_read_only`) in `error.details[0].code` become sentences; `deadline` drives the sitting countdown. Screens: `apps/web/src/screens/student/Exams.tsx` (opens, closes and time allowed; "Read" for a read-only paper; no Start before it opens or after it closes), `ExamSitting.tsx` (instructions, countdown). Phone apps later. `docs/web-on-api/exam-papers.md` rows "Read-only PDF/typed papers", "Paper kind, instructions, window, duration" and "Linking to a term exam" become "what works" with the web half.

## 8. Open questions for the owner

1. **Late submit.** Keep the refusal (section 5, point 1), or accept a late submit as "submitted at the deadline with the last saved answers" as Supabase does (the learner is never left with an attempt in limbo)? Either is a small change in `submitMyAttempt`.
2. **Link scope.** Draft exams of the current term only (this slice) or any non-archived exam of the school's class and subject? A published exam can never receive sent scores, so the draft rule avoids a dead link, but a teacher cannot link a paper made after the exam's marks were published.
3. **Scaling on send (W2.13).** Exact to two decimals (proposed), or whole marks as Supabase?
4. **Answer keys for staff.** The staff read still shows no questions (exam-papers-9). W2.13's script read needs them; may a teacher assigned to the class and subject read the key (Supabase: yes), and an Academics holder with no assignment?
5. **Reading a read-only paper before it opens.** A learner sees the title, window and instructions but not the text (as Supabase). Say if instructions should wait too.
