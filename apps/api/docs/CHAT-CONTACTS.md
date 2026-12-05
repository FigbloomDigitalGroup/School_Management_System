# Chat: who a person may start a chat with, and whose name they see (finding 29)

Roadmap: `docs/web-on-api/chats-notices-messages.md`, finding 29. The API half shipped with the teacher reads
(`docs/TEACHER-READS.md`); the web started using it in the change that added this file. On 4 Dec 2026 the owner decided that a
teacher may start a chat with a parent (open decision 4 of `TEACHER-READS.md`): that added one read,
`GET /me/teaching/chat-parents`, and one definer function, `teacher_chat_parents()` (migration 147), described below.

## The rule

Who may talk to whom is `public.may_talk(tenant, a, b)` (latest definition: migration `110_student_accounts.sql`), which
starting a chat and every message check again:

- staff with staff: `school_admin`, `teacher`, `driver` and `staff` may talk to each other;
- a parent with `school_admin`, and with a teacher of one of their children (class teacher or an active teaching assignment
  in the child's current class);
- a learner with `school_admin` and with a teacher of their own class; never learner with learner;
- anything else (a parent with a driver, with another parent, with a teacher who does not teach their child) is a 403.

## The four reads that make it usable

| Read | Who | What it returns |
|---|---|---|
| `GET /chat/contacts` | any member (authz class `authenticated`, no permission: chat is open to every member) | for a caller whose role is `school_admin`, `teacher`, `driver` or `staff`: the other members with one of those roles, an active account and a live membership, as `{ user_id, full_name, role }`, paged by `lower(full_name)`. Empty `200` for a parent or a learner. Another school's user is refused (403) |
| `GET /me/chat-contacts` | a parent (`resource.family.read`) or a learner (`resource.student.self.read`) | the school's administrators and the teachers `may_talk` allows, with what they teach (`docs/FAMILY-READS.md`) |
| `GET /me/teaching/chat-parents` | a teacher (`resource.teaching.read`) | the parents of learners in classes the teacher teaches, `{ user_id, full_name, role: "parent", reason }`, paged by `lower(full_name)`: see "A teacher and a parent" |
| `GET /chat/conversations` | any member, own conversations only | each conversation also carries `peer_user_id`, `peer_full_name` (the other person's account name) and `peer_role` (their role in this school, `null` once they left) |

Never returned by any of them: e-mail, phone, address or login id (titles only in the staff list). The staff list (`GET /staff`, `resource.staff.read`)
is not needed for chat any more; it stays what a school administrator uses.

## Who sees whose name

| Caller | Starts a chat with (picker) | Sees the name of |
|---|---|---|
| Plain teacher | the other active staff-role members (`/chat/contacts`) and the parents of the learners they teach (`/me/teaching/chat-parents`) | anyone in a chat they are in: a colleague, a parent, and a learner who wrote to them (`peer_full_name`) |
| Driver, office staff | the other active staff-role members (`/chat/contacts`) | anyone in a chat they are in: a colleague, and a parent or learner who wrote to them (`peer_full_name`) |
| School administrator | the staff list, or `/chat/contacts` | the same |
| Parent | the office and their children's teachers (`/me/chat-contacts`) | the person in a chat they are in |
| Learner | the office and their own class's teachers (`/me/chat-contacts`) | the person in a chat they are in |

A name is shown only for a chat the caller is a member of, and a chat can exist only between a pair `may_talk` allowed, so a
conversation never names someone the caller could not have been paired with. Another school's people are never listed (the
read is scoped to the caller's school, and `conversations` and `conversation_members` keep tenant row-level security).

## A teacher and a parent (decided 4 Dec 2026)

"A teacher should be able to start a chat with a parent." `may_talk` (110) already allowed the chat; what was missing was a read
that tells the teacher who those parents are (a parent's login is a row of `guardian_accounts`, which only the owner can read,
and a guardian record carries no account id, FIG-1614). `GET /me/teaching/chat-parents` is that read.

**Who is listed**: exactly the parent accounts `may_talk(teacher, parent)` allows, by the same conditions, read for ONE caller by
the definer function `teacher_chat_parents()` (migration 147; no argument, school and caller from the transaction settings; no
write). All of these hold, now:

- the caller has a live `teacher` membership and a linked, active, not archived staff record (`staff_members.user_id`);
- the parent has a live `parent` membership, an active account (`users.status = 'active'`) and a live `guardian_accounts` link
  (not revoked); the guardian record is active and not archived; the guardian-learner link is not archived; the learner is
  active and not archived;
- the learner is an active member of an active, not archived class whose academic year on the membership is the current one;
- the caller is that class's teacher, or holds an ACTIVE teaching assignment of that class.

**What is returned**: one row per parent account, `user_id`, `full_name`, `role` (`parent`) and `reason`: "Parent of Amina Ochieng
(Form 1 East)"; a parent with children in several of the caller's classes appears once, with each learner and class named (at
most three, then "and N more"), in name order. Only the learners of the caller's OWN classes are named: a second child of the
same parent in another teacher's class is never mentioned. A teacher already reads those learners' names on their class roster
(`/me/teaching/learners`), so the reason reveals nothing outside their own classes. No e-mail, phone, address, login id or
admission number. Paged (`limit` 1-200, `cursor`, fixed order `lower(full_name)` then id, `sort` refused; the cursor is bound to
the school and the caller).

**Who gets what**: `resource.teaching.read` is required, so a parent, a learner or a driver gets the audited 403, like the other
`/me/teaching/*` reads. A caller who holds it but is not a teacher of this school (an administrator, office staff, a teacher whose
staff record is not linked) or teaches nothing gets an empty `200`, as `/me/teaching/learners` does and as `/chat/contacts` does
for non-staff: having no classes is an ordinary state (a new term), not an error. Another school's member is refused (403: not a
member). Office staff and administrators are not offered parents through this read: `may_talk` gives office staff no parent chats,
and an administrator's picker is not changed by this slice.

**It cannot drift from `may_talk`**: starting a chat and every message still check `may_talk`. `test/chat.teacherParents.test.ts`
tries to start a chat as Teacher A and as another teacher with EVERY parent account of the test world (the ones in the list and
the ones that must not be) and checks the chats that start are exactly the list, then sends a first message and reads it as the
parent. A change to `may_talk` that is not made in `teacher_chat_parents()` fails that test.

A learner is still not offered to a teacher: a teacher can answer a chat a learner started (it is in their list, named, and
`may_talk` is checked on every message).

## Not covered
- A peer who has left the school keeps their name in an old chat but has no `peer_role`.
- There is no single-chat read (a chat is found in the caller's list) and no `GET /chat/unread-count` (the badge is the sum of
  `unread_count` over the list).

## Tests

`test/teacher.reads.test.ts` ("chat names": a teacher's contacts and what they never contain; school admin, driver and office
callers; paging by name and a refused `sort`; disabled and archived people drop out; a parent and a learner get an empty list; another school's
teacher is refused; each conversation names the peer and their role), `test/family.reads.test.ts` (a parent and their child's
teacher may chat, the teacher's list names the parent, another teacher's list does not, the picker never lists parents),
`test/stage12.chatUnread.test.ts`, `test/student.accounts.test.ts`, `test/chat.teacherParents.test.ts` (the teacher's parents:
every family that must not appear, who may read it, paging, equivalence with `may_talk`, the first message reaching the parent).
