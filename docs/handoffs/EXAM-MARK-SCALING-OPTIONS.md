# Decision #7: Online Exam Mark-Scaling Options for Schools

**Context:** When a teacher sends online exam results to the Gradebook (`POST /v1/tenants/:tenantId/online-exam-papers/:paperId/send-to-gradebook`), the online exam paper has its own `max_score` (for example, `25` or `40`) and the Gradebook assessment has its own `max_score` (for example, `30` or `100`).

We need school agreement on rounding when scaling `online_score / paper_max_score * assessment_max_score`.

---

## Options to Check with Schools

### Option A — Exact to Two Decimal Places (Recommended API Default)
- **Formula:** `round((score / paper_max) * assessment_max, 2)`
- **Example 1 (`17 / 25` into a `30`-mark CAT):** `(17 / 25) * 30 = 20.40` -> **`20.4`**
- **Example 2 (`19 / 30` into a `100`-mark Exam):** `(19 / 30) * 100 = 63.333...` -> **`63.33`**
- **Pros:** Matches `mark_entries.score` decimal support; avoids losing marks on small CATs or breaking tight class rankings/ties.
- **Cons:** Teachers used to whole numbers see decimals like `63.33` in the Gradebook unless report-card averages already round.

### Option B — Whole-Mark Rounding (Legacy Supabase Behaviour)
- **Formula:** `Math.round((score / paper_max) * assessment_max)`
- **Example 1 (`17 / 25` into a `30`-mark CAT):** `20.4` -> **`20`**
- **Example 2 (`19 / 30` into a `100`-mark Exam):** `63.333...` -> **`63`**
- **Pros:** Familiar whole numbers on every Gradebook cell; identical to legacy Supabase `send_exam_scores_to_gradebook`.
- **Cons:** Introduces up to `±0.5` mark distortion per paper (two learners with `17/25` and `16/25` can collapse to the same whole mark on a `10`-mark quiz).

### Option C — Nearest Half-Mark (`0.5`)
- **Formula:** `Math.round(((score / paper_max) * assessment_max) * 2) / 2`
- **Example 1 (`17 / 25` into `30`):** `20.4` -> **`20.5`**
- **Example 2 (`19 / 30` into `100`):** `63.333...` -> **`63.5`**
- **Pros:** Matches Kenyan paper-marking conventions (`.0` / `.5`) without messy `.33` / `.67` tails.
- **Cons:** Slightly differs from both legacy Supabase (whole) and exact proportion (`20.4`).

### Option D — School-Level Setting (`exact_2dp` vs `whole_number`)
- Default to **Option A** (or **Option B**), with a per-school finance/academics preference if some schools insist on whole marks while others want two decimals.
- **Trade-off:** Extra setting for admins to understand; recommended only if schools strongly disagree during consultation.

---

## Already Implemented for Decision #7 (No Further Input Needed)
- **Late submission auto-submit:** Once deadline + 120s connection grace passes, `submitMyAttempt` and overdue attempt reads automatically submit **only the answers already saved** stamped at the deadline (`submitted_at = deadline`), accepting nothing new after the grace window (`PUT .../answers` continues returning `409 exam_time_up`).
- **Office extensions & overrides:** `POST /v1/tenants/:tenantId/online-exam-papers/:paperId/attempts/:attemptId/override` (`extended_until`, `excused`, `excuse_reason`) and `attemptDeadline` honoring `extended_until` remain intact.
