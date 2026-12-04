# Parent pages (parent/*)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

Opened from the menu on an API build for a person with a `parent` membership: **Home**, **Fees**, **Timetable**, **Results**, **Homework**,
**Learning materials**, **Sports & activities**, **Bus**, **Health**, **Issued items**, **Inbox**, **Chats**, **Account** and
**Bloom study helper** (these 14 pages; **Behaviour** is in [behaviour.md](behaviour.md)). The pages are registered in `apps/web/src/api/pages/parent.pages.tsx`, under the
`parent` kind (`ParentPageDef` in `pages/types.ts`, `parentPageDefs` and `API_PARENT_PAGES` in `pages/index.ts`). The shell is the
parent's own console, `ApiParent.tsx` (it also holds the Home route), picked by role in `ApiConsole.tsx`. Every per-child read is
`GET /v1/tenants/{id}/me/children...` (`resource.family.read`); the server decides which learners are the caller's own on every call
(`apps/api/docs/FAMILY-READS.md`), so a parent whose link was removed sees "No child linked" on every page and a child of another
family is never reachable. The code is `packages/shared/src/api/parentApi.ts` (children, results, fees, homework, materials,
activities, items, report cards, early sign-outs), `parentHealthApi.ts`, `parentBusApi.ts`, `parentPayApi.ts`, `accountApi.ts` and
`aiApi.ts`.

## What works

- **Children and the switcher:** the parent's children, the chosen one in the address (`?child=`), a parent with two children, and a
  child with no class (pages open with their empty states).
- **Home:** fee balance and "Pay with M-Pesa", attendance this term, the mean grade (or the CBE learning-area level), the absence
  notice, and today's early sign-out (never the collector's ID or phone). The fee card's words come from `feeCardWording`
  (`packages/shared/src/feeCardWording.ts`, both builds): "Not billed yet" when the school has billed nothing for the term (it used to
  say "Cleared ... All KSh 0 paid"), the amount owed, "Cleared" for a billed invoice that is paid up, and "KSh N credit" when more was
  paid than was billed (`ChildInfo.credit`; on the API the family invoice read has `paid_minor` and `total_minor`, so the credit is
  their difference, which the API's own overpayment policy makes rare there).
- **Timetable (`parent/timetable`):** see the section below.
- **Fees (reads):** balance, billed, paid, what the invoice is made of, charges, receipts, and the proofs already sent with their
  status and reason. **Pay with M-Pesa** asks `POST /finance/mpesa/prompts` (allowed for a linked parent) and reads the payment back from
  the child's own fees until the provider says it settled; if M-Pesa is not set up for the school the dialog says so. **Payment proof**
  (W2.20): a parent can paste the confirmation SMS of a payment made at the bank, the paybill or the office and send it as a proof (see
  "Payment proofs, pasted only" below); the list of proofs reloads with the child's fees.
- **Results:** published exams by title and term, each mark with the school's own grade, the class mean (the server gives one only for
  3 or more marks) and "40 / 50" for a paper not marked out of 100; CBE strand results; the **published report cards** as a summary;
  progress over time from all terms in the family results read (up to 500 marks and 500 CBE rows), ordered by publication date.
- **Homework, learning materials, sports & activities, issued items:** what the API lists for the child (homework due in the last
  three weeks or later, with whether each piece is done and by whom, and **Mark done** / **Undo** for a learner in a young class only;
  materials by subject; clubs with role and patrons; items out and returned).
- **Health:** sick-bay visits, the medicines the school runs and their doses, the health details on file, and the medicines waiting
  for a guardian's consent: **I agree**, **No, do not give it** and **Withdraw my OK** use the existing consent endpoint.
- **Bus:** each child's route, own stop, bus plate, driver's first name, what the running trip says about them, and the bus's position
  while the trip runs. Read again every 15 seconds while the page is open (a plain timer: the API has no live feed). The page also lists
  the guardian's own transport notifications, follows their cursor pages, lets the guardian mark one read, and shows the API's delivery status.
- **Inbox (`parent/inbox`) and "From the school" on Home:** published school and class announcements addressed to the parent from
  `GET /v1/tenants/{tenantId}/communications/announcements/inbox`, reloaded on changes via polling (`subscribeAnnouncements`), with
  read acknowledgement sent via `POST .../read` when a message is opened. Each message carries `read_at` from the inbox, so the
  orange dot, the bold subject and the **Inbox** number on the menu show what has not been opened (W1.10d web half,
  `chats-notices-messages.md`); opening one drops the dot and the number at once.
- **Chats (`parent/chats`):** 1-on-1 text chats with school administrators and the parent's children's teachers from
  `GET /v1/tenants/{tenantId}/me/chat-contacts` and `/v1/tenants/{tenantId}/chat/conversations`, with 4–10 second polling via
  `subscribeChatMessages`.
- **Account (`parent/settings`):** the shared `AccountSections` view (read-only profile details from `GET /v1/auth/me`, password
  change via `POST /v1/auth/password/change`, two-step verification status from `/v1/auth/mfa/status`, and all five parent
  notification switches saved via `GET`/`PATCH /v1/me/notification-preferences`), the avatar menu's "My account" shortcut, and the
  linked-children count for this school.
- **Bloom study helper (`parent/study-helper`):** reads the school's study-helper state, access mode, current term and the selected
  child's opt-in choice from `GET /v1/tenants/{tenantId}/me/children/{learnerId}/ai-helper`, and turns the study helper on or off for
  the current term via `PUT /v1/tenants/{tenantId}/finance/ai-helper/optins`.

## Timetable (`parent/timetable`)

Reads `GET /v1/tenants/{tenantId}/me/children/{learnerId}/timetable` for the chosen child (`apiFetchChildTimetable`,
`packages/shared/src/api/familyTimetableApi.ts`; the child chooser and `?child=` work as on the other parent pages) and draws the same
Monday-to-Friday grid as the learner's own Timetable page (`components/WeeklyTimetable.tsx`: the time of each period down the side, the
subject, room and teacher in each box, and the period on now marked NOW). The page says, in plain words, which of these it is:
nothing published yet, a published timetable with no Monday-to-Friday periods, the week, or, when the read is refused or fails, the
server's own words (`components/ChildTimetable.tsx`; a parent with two children sees one child's week at a time, with a skeleton while
the other loads).

What it does not show:

- **A draft, or a period the office has added since it last published.** The API gives a family only the newest PUBLISHED snapshot of the
  class's periods (see "Publishing a class timetable" in [timetable-classes-courses.md](timetable-classes-courses.md)); the page says
  when the school published it and that a change not yet published is not shown. Older versions are not listed.
- **Saturday and Sunday periods** (the grid is Monday to Friday, as everywhere), the term, and a period's own name: a period has no
  free-text label on the API, so it is named by its subject ("Lesson" if the subject has no name).
- **Why there is nothing**: a class that was never published and a child with no class this academic year both come back as
  `{ "timetable": null }`, so the empty state names both.

The Supabase build has no parent Timetable page and keeps none: `parentCapabilities().timetablePage` is false there, so
`ConsoleShell` leaves the menu entry out, and its router has no such route.

## What is hidden on the API build, and why (`parentCapabilities()` in `capabilities.ts`)

| Hidden | Why |
|---|---|
| A photo or PDF of the slip with a proof of payment (`paymentProofFiles`) | its file needs object storage, which is not set up (A5, FIG-1873, F2); a parent sends the pasted confirmation message only (`paymentProofSubmit` is on, W2.20) |
| Invoice and receipt signatures; documents to sign on Home | signatures wait on C12 (FIG-1880) |
| Worksheets and videos on a piece of work | files wait on A5 (the done state and Mark done are on the API build since W2.1: a parent may mark work only for a learner in a young class, and "Undo" is offered for what the parent marked) |
| Open a material's file | files wait on A5: the title, subject, date and the teacher's note are shown, with a note saying so |
| Report card PDF | the family read gives the child's own summary, not the subject rows; the PDF is made per class |
| Online exam papers and tests | not in the family read (missed or excused papers are: they show under an exam since W2.14, never as a 0) |
| Fixtures, trips and awards under activities | the family read has clubs and teams only |
| Bio data, health details and home address (Home); live-class banner; call the school | not in the API (C13 for calls and online classes); a parent cannot change health details on the API yet |
| Ask the nurse to give a medicine | parents have no such write (the school asks, the family consents) |
| Request bus notifications with the notify button; arrival time on the map | there is no API opt-in endpoint, and the API sends no stop coordinates or route line (finding `parent-2`); existing notifications can be read above |
| Inbox attachments and signature requests | files wait on A5 and signatures on C12 |
| Chat file attachments, voice/video calls, unread badges, and chatting with learners | files wait on A5, calls on C13, unread counts are not reported, and learners have no accounts on the API yet |
| Editing own name, phone or photo, and resetting a child's learner password (`parent/settings`) | `PATCH /v1/auth/me` and file storage (A5) do not exist yet, and learners have no sign-in accounts on the API yet (A4) |
| Study helper monthly question counts and co-guardian names (`parent/study-helper`) | per-learner AI usage is not tracked yet, and the family read omits co-guardian user IDs (`aiCapabilities().studyHelperUsage`) |

## Payment proofs, pasted only (W2.20, web half)

- **Flags:** `Parent.paymentProofSubmit` and `Student.paymentProofSubmit` are on for the API build. The new flag `paymentProofFiles` (Supabase on, API off,
  on the parent and student capabilities) keeps the file picker out of `PaymentProofForm`; the form then says a photo or PDF of a slip cannot be sent yet and
  to show it at the school office. The Supabase build is unchanged.
- **Call:** `apiSubmitPaymentProof` (`packages/shared/src/api/parentPayApi.ts`) is `POST /v1/tenants/{tenantId}/finance/proofs` with `invoice_id`, the pasted text
  as `sms_text`, and what `parsePaymentSms` read (`txn_source`, `txn_code`, `txn_amount_minor`, `txn_at`, `txn_payee`, `txn_payee_number`, `txn_account`) and
  the optional `note`; no `file`, and nothing about who is sending (the server decides: `guardian` for a parent, `learner` for a learner). A fresh
  `Idempotency-Key` goes with every send. It is reached through `sendPaymentProof` (shared), which `uploadPaymentProof` (web) calls on the API build.
- **Who may send:** a parent for a child they are linked to, a learner for their own invoice. Anyone else, and an invoice that does not exist, get the same 403
  "This account is not linked to the learner as a guardian."
- **What the person is told:** the server's own words for a refusal (409 "A proof with this transaction code is already waiting for review", 409 "That
  transaction is already recorded as a payment", 409 "The invoice is voided", 400 "The transaction code does not appear in the message"), our words when there
  was no answer. Before anything is sent the adapter refuses what it can already know: no transaction code, a message under 10 or over 2,000 characters, a
  note over 500, a file.
- **The list:** on the API the proofs come with the child's fees (`GET .../me/children/{learnerId}/fees`), so after a send the screen reads the fees again
  (parent `reload()`, learner `reloadKey`), not the Supabase proof list.
- **"How to pay" (`schoolPaymentDetails`, on):** the school's paybill, till, bank details and note come from `GET /v1/tenants/{tenantId}` (`paymentPaybill`, `paymentTill`,
  `paymentBankDetails`, `paymentNotes`), which every member of the school may read, so `tenantFromApi` fills `tenant.payment_*` for a parent as for anyone else; Fees, the
  M-Pesa dialog's offline fallback and the proof form's "wrong payee" check all read them from there. A school that has set none shows none (null, never a made-up
  value). The school administrator sets them under Setup, "Payment methods" (`Setup.paymentMethods`, on): `saveSchoolPaymentMethods` sends all four in one
  `PATCH /school-profile` (a blank clears a value; paybill and till are 5 to 7 digits, the two texts up to 500 characters, all said in words before sending), only a
  full school administrator may, and the API asks for the password again (the client prompts and retries). The learner's Fees page reads the same fields.
  The admin Fees collection's own `school` figures stay null on the API build: the screen reads `tenant`.

## How the model is mapped

- Money is `*_minor`, shown as before. "This term's invoice" is the **newest invoice that is not voided** (finding `parent-4`).
- A mark is turned into a percentage (`score / max_score`), keeping the raw score. An exam is the assessments of one title in one
  term; two terms with the same title are named with the term.
- The child's class has no education level (finding `parent-1`), so it is read from the class name ("Form 2", "Grade 4", "PP1"), then from
  the year (7 to 12 are junior and senior school, 5 and 6 are primary); for years 1 to 4 a child with strand results and no exam marks
  is read as primary, anyone else as an 8-4-4 Form.
- Attendance is the percentage of sessions with a mark that were present or late, leaving out an afternoon absence after an early
  sign-out (the school's own counting mode is not readable by a parent: per session is used).
- A guardian answers a medicine through `POST /health/medications/authorizations/{id}/consent`; the school makes the authorization.
- Study-helper status comes from `GET /me/children/{learnerId}/ai-helper` (`school_on` true when the school has a row in
  `finance_ai_helper_settings`, `current_term` from `academic_terms.is_current`), and turning it on or off sends `current_term.id` to
  `PUT /finance/ai-helper/optins`.

## Checked on a real API (lighter checks)

A school with three parents: one with two children (the switcher, every page above), one whose child has no class, and one whose
link was revoked. Not tried: a real M-Pesa prompt (it needs provider keys; locally the API answers 503 and the dialog says so), CBE
results in a browser (unit tests only), two academic years, and the phone apps.

## Things found in the API while doing this (numbered `parent-1` to `parent-8` so that no other area shares a number)

parent-1. **A child's class carries no education level.** `FamilyChildClass` has `id, name, form_level, stream, academic_year_id`; the
    level picks the grading scheme and whether the child is on the CBE rubric, so the web guesses it from the name and year. Adding
    `education_level` (and `pathway`) to the class in `/me/children` would remove the guess.
parent-2. **`GET /me/transport` is untyped in the OpenAPI file** (`{ [key: string]: unknown }`) and has no coordinates for the child's stop
    and no list of the route's stops, so the family map shows the bus only and cannot say when it will arrive. Typing the answer and
    adding the route's stops (name, order, lat, lng) for the child's own route would bring the map and the arrival time back.
parent-3. **(Resolved in W2.20: the details are on `GET /v1/tenants/{tenantId}`, readable by every member; the finding as first written follows.) A parent cannot read how to pay.** `GET /school-profile` is a 403 for a parent (and each page load makes that call and is
    audited as a denial), and no other read carries the school's paybill, till or bank details. A family-readable payment-methods
    read, or the details inside `/me/children/{id}/fees`, would show "How to pay" and the offline fallback of the M-Pesa dialog.
parent-4. **There is no "current term" for a parent.** `FamilyTermRef` has `id` and `label` only, so "this term's invoice" is the newest
    invoice that is not voided, and a past term's balance can stand in until the new term is billed. `is_current` on the term (or a
    `current_term` in `/me/children`) would settle it.
parent-5. **The family reads leave out** (the homework parts are resolved: the teacher's name and hand-in method in W1.1, the done state and who may mark in W2.1) the school's attendance counting
    mode, fixtures and awards for activities, and the route's stops. Each is a hidden control above. (Missed or excused papers are
    resolved in W2.14: `absence` on the results read, `Parent.examAbsences` on.)
parent-6. **Paying reads the payment back through the child's fees.** A parent may start a prompt but not read `GET /finance/payments/{id}`
    (the office's read), so the web re-reads the whole fees list every 3 seconds for up to 90 seconds. A family read of one payment
    would be one small call.
parent-7. **Parents cannot ask for medicine or hear from the sick bay.** The consent endpoint answers a medicine the school started; the
    old "ask the nurse to give a medicine" has no write. The school's notices about a visit now show on the Health page and in its
    badge (W2.4, finding 15 fixed), next to the visits and doses.
parent-8. **Study-helper opt-in write needed a family read.** `PUT /finance/ai-helper/optins` authorizes linked parents only
    (`assertMayPayFor`) and requires `term_id`, whereas `GET /finance/ai-helper/settings`, `GET /finance/ai-helper/optins` and
    `GET /academic-terms` all require staff permissions (403 for parents). Added `GET /me/children/{learnerId}/ai-helper` (`inChild` /
    `resource.family.read`, no migration or grant change) so a parent can read the school's study-helper settings, the current term and
    their own child's choice without exposing co-guardian user IDs.
