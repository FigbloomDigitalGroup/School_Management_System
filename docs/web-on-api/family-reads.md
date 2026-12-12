# Family reads (API side of A1, FIG-1869)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.


The API has the reads the parent pages need (PR #359; design and rules in `apps/api/docs/FAMILY-READS.md`). The parent
pages that use them are described in [parent-pages.md](parent-pages.md); signed-in learners use the same child-scoped results read for their own learner id.

- `GET /v1/tenants/{t}/me/children`: the parent's own children in that school, with each child's current class.
- Per child, `GET /v1/tenants/{t}/me/children/{learnerId}/…`: `attendance`, `results`, `report-cards`, `homework`,
  `materials`, `timetable`, `fees`, `activities`, `items`, `health`. Any learner who is not the caller's child is a 404.
- `GET /v1/tenants/{t}/me/chat-contacts`: who a parent may start a chat with.
- Bus: `/me/transport`; guardian notifications from `GET /me/transport/notifications`, with `POST .../{notificationId}/read` to acknowledge one.
- Progress over time: the Results charts use `GET /me/children/{learnerId}/results` without a term filter, so every term in the response is included (up to 500 marks and 500 CBE rows). The family response has no term start date; exams are ordered by publication date.
- Paying (M-Pesa prompt, invoice PDF, payment proof, AI-helper opt-in) now works for a parent whose account link reaches
  the learner. Class and form-level notices now reach the parents of children in them, and a parent may chat with their
  child's teachers.
- All of them need permission `resource.family.read`, which only parents hold.

Things found while doing it:

14. **Learners have no sign-in on the API** (A4). There is no link from an account to a learner record and no flow that
    makes a `student` membership. It needs owner decisions first (who makes the login, how a child without e-mail gets
    a password, session length, MFA, chat); see "Student accounts" in `apps/api/docs/FAMILY-READS.md`. The student
    pages stay on Supabase until then.
15. **Sick-bay notices to guardians were never written. FIXED in W2.4.** `medical_notices` existed and nothing wrote it. Since
    W2.4 (`apps/api/docs/SICK-BAY-NOTICES.md`, migration 138) a visit's outcome that is set or changes tells the learner's guardians
    who have an account (in the app, and a push), and a parent reads them from `GET .../me/children/{learnerId}/health/notices`,
    the unread count and the mark-read route. The family health read still shows the visits.
16. **Push for class and form-level announcements counts nobody.** The worker's eligibility count covers only
    whole-school, role, user and people audiences (migration 063), for staff and parents alike.
