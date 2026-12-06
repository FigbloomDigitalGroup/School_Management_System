# Announcements composer (admin/announcements)

The composer's reach counts on the API build (W2.18). The API half is `GET /communications/announcements/reach`
(`apps/api/docs/ANNOUNCEMENT-REACH.md`, migration 140); this is the web half (`announcementsApi.ts`, `announcementsCapabilities()`).

## What works on the API build

- The headcount beside each audience (whole school, parents, learners, teachers, staff, a year group, a class), **"Reaches N accounts"**
  before sending, and "Sent to N accounts" after. It is the number of **accounts that would see the announcement**, by the server's own
  rule, not a count of people: a parent or learner with no login is not in it, and neither is a disabled user, a revoked account, an
  ended link or an ended teaching assignment.
- For a class or a year group the number is parents + learners + the class's teachers, because that is who the server shows it to. A
  note under "Reaches" says so.
- A year group is matched on its number only (Grade 1 and Form 1 are both level 1), in the current academic year for parents and
  learners. A school with a primary and a secondary level that share a year number would reach both.
- If the reach cannot be read (the sender lacks `resource.announcement.write`, or the call fails) the composer shows **no number**,
  never a zero, and sending is not blocked.
- **"Recently sent" shows the school's own announcements only.** It asks for `published=true&exclude_personal=true&limit=5`, so notices to
  ONE person (leave approvals, behaviour entries, class promotion notices, one row per recipient) do not fill its five slots. They
  stay announcement rows and still reach the recipient's inbox (`apps/api/docs/ANNOUNCEMENT-INBOX.md`).

## Hidden on the API build, and why

| Hidden | Why |
|---|---|
| "Parents / Learners / Both" for a class or a year group (`Announcements.recipientsChoice`) | **announcements-1.** The server's audience rule never reads `recipients`, so an announcement to a class "for parents" is also seen by its learners and teachers. Offering the choice would promise something the server does not do. Ask: either honour `recipients` in `communications_audience_reaches` (owner decision) or leave it off. |
| SMS cost preview, SMS and email channels (`Announcements.smsAndEmail`) | no SMS or email is sent on the API |
| Attachments, signatures, the AI writing helper | file storage (A5), signatures (C12), a Supabase edge function |

## Things found while doing this

- **announcements-1. `recipients` is ignored by the server** (above). The Supabase composer sent it and the old reach counts followed
  it, so on Supabase "Parents only" is exact; on the API it was never honoured, and until this slice the composer simply offered it.
- **announcements-2. A guardian with no account cannot be told how many there are.** The count is of accounts. A school that wants to
  know how many families it cannot reach through the app needs the guardian list, not this read.

## Verified, and not

- Unit tests for the mapping (roles to the composer's rows, a class and a year group as parents + learners + staff, a year group with
  no row, the staff role set), for the read being made with the composer's data, and for a refused read showing no number.
- The API half's tests publish announcements to a class and a form level and read every account's inbox, and the counts match.
- **Not run: a browser pass** of the composer on a real API.
