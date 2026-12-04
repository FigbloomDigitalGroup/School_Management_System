# Chat: who a person may start a chat with, and whose name they see (finding 29)

Roadmap: `docs/web-on-api/chats-notices-messages.md`, finding 29. The API half shipped with the teacher reads
(`docs/TEACHER-READS.md`); the web started using it in the change that added this file. No database change, no new route.

## The rule

Who may talk to whom is `public.may_talk(tenant, a, b)` (latest definition: migration `110_student_accounts.sql`), which
starting a chat and every message check again:

- staff with staff: `school_admin`, `teacher`, `driver` and `staff` may talk to each other;
- a parent with `school_admin`, and with a teacher of one of their children (class teacher or an active teaching assignment
  in the child's current class);
- a learner with `school_admin` and with a teacher of their own class; never learner with learner;
- anything else (a parent with a driver, with another parent, with a teacher who does not teach their child) is a 403.

## The three reads that make it usable

| Read | Who | What it returns |
|---|---|---|
| `GET /chat/contacts` | any member (authz class `authenticated`, no permission: chat is open to every member) | for a caller whose role is `school_admin`, `teacher`, `driver` or `staff`: the other members with one of those roles, an active account and a live membership, as `{ user_id, full_name, role }`, paged by `lower(full_name)`. Empty `200` for a parent or a learner. Another school's user is refused (403) |
| `GET /me/chat-contacts` | a parent (`resource.family.read`) or a learner (`resource.student.self.read`) | the school's administrators and the teachers `may_talk` allows, with what they teach (`docs/FAMILY-READS.md`) |
| `GET /chat/conversations` | any member, own conversations only | each conversation also carries `peer_user_id`, `peer_full_name` (the other person's account name) and `peer_role` (their role in this school, `null` once they left) |

Never returned by any of them: e-mail, phone, address, login id or title. The staff list (`GET /staff`, `resource.staff.read`)
is not needed for chat any more; it stays what a school administrator uses.

## Who sees whose name

| Caller | Starts a chat with (picker) | Sees the name of |
|---|---|---|
| Plain teacher, driver, office staff | the other active staff-role members (`/chat/contacts`) | anyone in a chat they are in: a colleague, and a parent or learner who wrote to them (`peer_full_name`) |
| School administrator | the staff list, or `/chat/contacts` | the same |
| Parent | the office and their children's teachers (`/me/chat-contacts`) | the person in a chat they are in |
| Learner | the office and their own class's teachers (`/me/chat-contacts`) | the person in a chat they are in |

A name is shown only for a chat the caller is a member of, and a chat can exist only between a pair `may_talk` allowed, so a
conversation never names someone the caller could not have been paired with. Another school's people are never listed (the
read is scoped to the caller's school, and `conversations` and `conversation_members` keep tenant row-level security).

## Not covered (left for the owner)

- **A teacher cannot start a chat with a parent or a learner.** `may_talk` allows it, but no read gives a teacher their
  parents' or learners' account ids (a guardian record has none, FIG-1614), and `/chat/contacts` deliberately lists staff only.
  Whether a teacher should be offered the parents and learners of their classes is an owner decision (`TEACHER-READS.md`,
  open decision 4). A teacher can answer a chat a parent or learner started: it is in their list, named, and `may_talk` is
  checked on every message.
- A peer who has left the school keeps their name in an old chat but has no `peer_role`.
- There is no single-chat read (a chat is found in the caller's list) and no `GET /chat/unread-count` (the badge is the sum of
  `unread_count` over the list).

## Tests

`test/teacher.reads.test.ts` ("chat names": a teacher's contacts and what they never contain; school admin, driver and office
callers; paging by name and a refused `sort`; disabled and archived people drop out; a parent and a learner get an empty list; another school's
teacher is refused; each conversation names the peer and their role), `test/family.reads.test.ts` (a parent and their child's
teacher may chat, the teacher's list names the parent, another teacher's list does not, the picker never lists parents),
`test/stage12.chatUnread.test.ts`, `test/student.accounts.test.ts`.
