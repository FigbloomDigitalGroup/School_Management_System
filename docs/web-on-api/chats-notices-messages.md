# Chats, notices and messages

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.


`admin/chats`, `teacher/chats`, `teacher/notices` and `teacher/messages` run on an API build. The screens are the Supabase
app's own; the shared functions behind them (`chat.ts`, the notice functions in `teacherData.ts` and `otherStaff.ts`,
`subscribeAnnouncements` in `parentData.ts`) branch on `onApi()` into `api/chatApi.ts`, `api/noticesApi.ts`,
`api/inboxApi.ts` and `api/directoryApi.ts`. `staff/chats` and `staff/notices` use the same functions: when the staff shell
exists it needs only the two routes.

| Page | On the API build |
|---|---|
| `admin/chats` | "My chats" only: list, start a chat, read and send text. The "All school chats" and "Calls" tabs are hidden |
| `teacher/chats` | The same list and thread. A plain teacher sees every name (from the list) and starts a chat with a colleague from `GET /chat/contacts` or with a parent of a learner they teach from `GET /me/teaching/chat-parents` (4 Dec 2026); a learner's chat to them is named, but they cannot start one (finding 29) |
| `teacher/notices` | The inbox, newest first, with the notice's text, and unread marks: an orange dot and a bold subject on a notice not opened yet, and the number on the menu entry (W1.10d web half). No attachments or signatures |
| `teacher/messages` | Opens. A teacher without the Communication area gets a message saying why instead of a composer (finding 33) |

## Notice read state (W1.10d, web half)

`noticesCapabilities().readState` is on for both builds. Web and shared code only; it uses the inbox's `read_at` (API PR #465) and
the existing `POST .../read`.

- `unread` on a notice is `read_at === null`, except a notice the person wrote themselves (the inbox includes those), which is never
  unread to its writer. An item with no `read_at` at all (an API older than the field) counts as read, so a version skew never
  floods anyone with unread marks.
- Opening a notice tells the server once (`POST .../read`, idempotent), flips the dot off at once and takes one off the menu badge.
  A list read that was already on its way when a notice was opened does not turn it back to unread.
- The menu badge on the API build is `useApiNoticeUnread` (`apps/web/src/lib/useApiNoticeUnread.ts`): one count read when the
  console mounts and again when the inbox poll (`subscribeAnnouncements`) sees a notice come in or change, through
  `apiCountUnreadNotices`, which pages the inbox and counts (it does not read the staff list). It is on `teacher/notices` and
  `parent/inbox`, where the Supabase shells have a notices badge. The other staff console and the learner console have none on
  Supabase either, so none here; `staff/notices` shows the dot and the bold subject through the same screen.
- **Limit:** the inbox cannot be filtered, so the count and the list both read only the newest `INBOX_NOTICES` (400). An unread
  notice older than the newest 400 is neither listed nor counted. A read made on another device shows here at the next full read
  (the poll only watches the newest 50 notices' ids and publish times).

Not done: a `GET .../inbox?unread=true` or an unread count endpoint (it would make the badge one cheap call and lift the 400 cap),
read state on the learner's `student/notices` page (it shows no unread marks on Supabase either), and an unread dot on the parent
Home's "From the school" list.

## Polling instead of realtime

The API has no push channel, so `packages/shared/src/api/poll.ts` asks again every few seconds. The header of that file
is its documentation. In short: `startPolling`, `pollNewItems` (the shape of `subscribeChatMessages` and the other
`subscribe*` helpers that deliver rows) and `pollChanges` (the shape of `subscribeAnnouncements`); one request at a time;
paused while the tab is hidden and after 10 minutes with no input, so a tab left open does not keep the API's idle timer
alive; one catch-up request when the person comes back; a longer wait after failures. An open thread asks every 4.5 s, the
chat list every 10 s, the notices inbox every 30 s. The fleet, visitors and parent slices use the same file.

## What is hidden on this build, and why

`chatCapabilities()` and `noticesCapabilities()` in `packages/shared/src/capabilities.ts`; the shared function behind each
control throws `NotOnApiError`.

| Hidden | Missing in the API |
|---|---|
| Sending and opening files in a chat | chat messages are text only; files wait on storage (A5, FIG-1873) |
| Voice and video calls, and the school's call log | not in the contract (C13) |
| "All school chats" (the office reading every chat) and the line "The school's administrators can read this chat" | nobody can read a chat they are not in, the office included (finding 30) |
| Notice attachments, "Waiting for your signature", the AI writing helper in Messages | storage (A5), signatures (C12), an edge function; the same as the Announcements page |

## How the model is mapped

- A chat has `peer_user_id`, `peer_full_name` and `peer_role` (the other person's account name, and their role in this school,
  `null` once they left), `last_message_at`, and the list's `last_message` and `unread_count`. The name is the staff list's
  when the person may read it (`GET /staff`, `resource.staff.read`: a school admin and the People area; it also has the staff
  title; kept for a minute per school), else `peer_full_name`. So a plain teacher sees every name, a parent's or a learner's
  included, for the chats they are in. "Someone at the school" is left only for an API that sends no name. A peer who has left
  keeps the name and shows the role word "Staff" (nothing says more).
- The chat list's preview and unread count come with the list: `last_message` and `unread_count` on each conversation
  (W1.10e, PR #466), so there is no request per chat. Opening a chat marks it read (`POST .../read`), the list reloads
  and the count drops to 0; the caller's own messages never count, so sending does not make a chat unread.
- The menu badge is the sum of `unread_count` over every page of the list (the same total as Supabase's
  `my_chat_unread_count`), read when the app opens, every 20 seconds, when a chat's `last_message_at` moves and when a
  chat is marked read. Not done: a `GET /chat/unread-count` would be cheaper than reading the list for the badge.
- "Start a chat" offers, by whom it is: a parent and a learner the school office and their teachers (`GET /me/chat-contacts`);
  a person who may read the staff list the staff who have an account (`userId` on the staff record), active, other than them;
  everyone else (a plain teacher, a driver, the office) `GET /chat/contacts`, the other active staff-role members by name and role,
  read a page at a time with no other field (no e-mail, phone or title, so the line under a name is the role: "Teacher",
  "School office", "Driver", "Staff"). Who may talk to whom is the server's `may_talk`: staff with staff, a parent with the
  school office or a teacher of their child. A refused pair is a 403 on the first message, shown as the server's own words.
  A plain teacher is also offered the parents of the learners in the classes they teach, after the colleagues, from
  `GET /me/teaching/chat-parents` (owner decision of 4 Dec 2026): by name, with the reason as the line under the name ("Parent of
  Amina Ochieng (Form 1 East)"), so the picker's search finds a parent by their child's name or class. The read is not made for
  anyone whose permission list lacks `resource.teaching.read`, nor for office staff, administrators, parents or learners (a
  teacher who teaches nothing gets an empty list, not an error); an API that does not have the route yet (404) shows the colleagues
  only. A learner is not offered to a teacher: a teacher can answer a chat a learner started, not start one
  (`apps/api/docs/CHAT-CONTACTS.md`).
- A thread is the newest 1,000 messages. A poll asks for the newest 50 and merges by id.
- The notices inbox is `GET /communications/announcements/inbox`: what reaches the person (whole school, their role, them by
  name, the classes they teach) and what they wrote. That is more than the Supabase list, which showed only whole-school
  notices and ones sent to the teacher by name. "From" is "You" for their own, a teacher's name when the staff list can be
  read, else "School office".
- "Sent by you" is the person's own published notices, read from the inbox (a teacher cannot read the composer's list, and
  drafts are not in the inbox). Opening a notice calls `POST .../read` once, for when the inbox says what is read.
- A class message is an in-app announcement with audience `{ kind: "class", class_id, recipients }`, created and published.
  `recipients` is stored but the server's reach rule ignores it. Parents and learners are not reached until their accounts
  are linked (FIG-1869): only the teachers of that class see it. The composer says so.
- A teacher who holds an admin area lands in the admin console on this build, which has no console switch yet. Their
  `teacher/chats`, `teacher/notices` and `teacher/messages` are reachable by address only, as `teacher/leave` is.

## Things found in the API while doing this (for the owner)

29. **The chat list was only ids. RESOLVED for names and for starting a chat with a colleague** (the last message and the unread
    count were added in W1.10e, PR #466). The API already answered `peer_full_name` and `peer_role` on each conversation and had
    `GET /chat/contacts` (the teacher reads, `apps/api/docs/TEACHER-READS.md`), but the web did not use them: a plain teacher, who
    cannot read `/staff`, saw every chat as "Someone at the school" and a picker that said the list was not on the new system.
    The web now names a chat from the list and offers a plain teacher `GET /chat/contacts` (`apps/api/docs/CHAT-CONTACTS.md`).
    A teacher can now start a chat with a parent (owner decision of 4 Dec 2026, TEACHER-READS.md open decision 4):
    `GET /me/teaching/chat-parents`, migration 147 (the parents `may_talk` allows, with a reason; FIG-1614's missing account id is
    read inside one definer function, never returned to anyone else). Still missing: a teacher cannot start a chat with a learner;
    there is no single-chat read and no `GET /chat/unread-count` (the badge sums the list).
30. **No oversight read.** `listMessages` needs membership of the chat, so the office cannot read other people's chats, and
    there is no school-wide list. The Supabase app tells families and teachers "The school's administrators can read this
    chat", and the Communication area is described as reading the school's chats. That is a product and privacy decision
    first, an endpoint second.
31. **Chat messages come newest first with no `since`**, so a poll re-reads a page. A `since` (or `after`) cursor on
    `GET .../messages` and on the conversation list would make polling cheaper (B7).
32. **The announcements inbox has no read state and no author name.** Items have the composer's shape, with `author_id`
    only. `communications_announcement_reads` is written by `POST .../read` and was never returned. **The read state is
    now returned** (W1.10d, `apps/api/docs/ANNOUNCEMENT-INBOX.md`: `read_at`, null when unread) **and the web uses it**:
    `Notices.readState` is on for the API build (see "Notice read state" below). Still missing: the author's name and role on each inbox item. Class and year-group notices also reach no parent or learner
    until their accounts are linked (FIG-1869), and `recipients` in a class audience is ignored by
    `communications_audience_reaches`.
33. **A teacher cannot send a class message.** `POST /communications/announcements` and `.../publish` need
    `resource.announcement.write`, which only the school admin role and the Communication area hold. The check for a `class`
    audience does not look at who the sender is: anyone with the permission can post to any class. A rule that lets a teacher
    create and publish a `class` announcement for a class they teach (the reach function already knows who teaches what)
    would make the Messages page work for the people it is for. It widens who may write to families, so it is the owner's
    call.
34. **`/notifications` is not announcements.** It lists generic in-app notifications (transport, medication and so on; its
    items are an untyped `object` in the OpenAPI file), and publishing an announcement creates none. The Notices page does
    not use it. A bell or a notification centre would be a new screen the web app does not have.
