# Announcement inbox: read state (W1.10d)

Status: API implemented on `feature/api-notices-read-state-w110d` (no database migration needed). The web half
(`Notices.readState`) follows after this PR merges into `dev-joe`.

## What changed

`GET /v1/tenants/{tenantId}/communications/announcements/inbox` returns `read_at` on every item: the time the signed-in
person first marked the notice read, or `null` while they have not. Items use the new `CommunicationsInboxAnnouncement`
schema (the `CommunicationsAnnouncement` fields plus a required, nullable `read_at`). The admin list, get and publish
responses are unchanged and still return `CommunicationsAnnouncement`.

Nothing else moves: no new endpoint, no new permission (any school member may read their own inbox, as before), no new
audit event.

## Why no migration is needed

Migration `048_communications_announcements.sql` already created `communications_announcement_reads`
(`announcement_id`, `user_id`, `read_at timestamptz NOT NULL DEFAULT now()`, primary key `(announcement_id, user_id)`),
with `GRANT SELECT, INSERT ... TO figbloom_app`. `POST .../announcements/{announcementId}/read` already inserts the row
(`ON CONFLICT DO NOTHING`), so a second read keeps the first time. Migration `063_stage12_security_and_rls.sql` adds the
restrictive `communications_announcement_reads_user_scope` policy (`user_id = app_current_user_id()`).

The inbox query left-joins that table on `(tenant_id, announcement_id)` and `user_id = <caller>`. The join is pinned to the
caller in the SQL, and the policy refuses any other person's row as a second layer, so `read_at` can never be someone
else's time. The primary key makes it at most one row per notice, so the join cannot duplicate or drop inbox rows, and the
keyset cursor (published time, then id) pages exactly as before.

## Behaviour to know

- A notice the person wrote starts unread for them too, until they mark it read.
- `read_at` is per person: one person reading a whole-school notice does not mark it read for anyone else.
- The cursor fingerprint covers the query text, so a cursor issued before this change is refused (`400
  validation_error`) once after deploy; clients restart from the first page.
- `notifications.read_at` (push and in-app notification feed) is a different table and is not part of this.

## The composer's list leaves out personal notices on request (`exclude_personal`)

`GET /v1/tenants/{tenantId}/communications/announcements` (the admin list behind the Announcements page's "Recently sent")
takes one new OPTIONAL query parameter, `exclude_personal` (`true`, `1`, `false` or `0`; absent or empty is false).

**Why.** A notice to ONE person is an announcement row too (audience `{"kind":"user","user_id":...}`). Leave approvals, behaviour
entries and, since migration 149, class promotion (`notify_families`: one row per recipient, so promoting a class of 40 writes
dozens) all write them. The list had no audience filter, so the web's "Recently sent" (`published=true&limit=5`) was filled by
them and the school's real announcements fell out of its five slots. (It also made the browser test that looks for the seeded
"Welcome to Term 1" on that page depend on nobody having written a personal notice since.)

**What it does.** With `exclude_personal=true` the list adds `AND audience->>'kind' IS DISTINCT FROM 'user'` to its WHERE, before the
keyset ordering and the limit, so the limit counts only what is kept. Every other audience kind stays: `whole_school`, `role`,
`roles`, `class`, `form_level` and `people` (a `people` audience of one profile is still a group-style notice; only kind `user` is
personal). It works with `published`, `since`, `limit` and `cursor`. Authorization (`resource.announcement.read`), the audit rule and the
response shape are unchanged.

**Contract.**
- Absent, empty, `false` or `0` is exactly today's list: the query text, its bind parameters and the cursors it issues are unchanged
  (the clause is a literal added only when asked, with no extra parameter).
- Any other value (`yes`, `2`, `TRUE`, the parameter given twice) is `400 validation_error`, as the other boolean parameters
  (`optionalBool`) do; it is not silently ignored. The value is checked before the permission, like `limit` and `cursor`.
- A cursor belongs to the query it came from. The cursor fingerprint covers the query text, so a cursor issued with the filter is
  refused without it (and the other way round) with `400 validation_error` "cursor does not match this query"; a client that adds or
  drops the parameter starts again from the first page. Paging with the filter on does not skip or repeat a row: a WHERE filter
  does not change the (created_at, id) order, and the tests page a mixed set (ties on `created_at` included) at limits 1, 2, 4, 6 and 7.

**What is NOT changed.** Leave approvals, behaviour notices and promotion notices stay announcement rows. They still reach the
recipient's inbox (`GET .../announcements/inbox`, which has no such parameter) and are still
found by id (`GET .../announcements/{announcementId}`). Only the admin "Recently sent" list leaves them out, and only when its caller
asks. Nothing is deleted, hidden from the author or changed in the database.

**Cost, honestly.** No migration. The table's only index is `(tenant_id, published_at DESC NULLS LAST, created_at DESC)`; the list orders by
`(created_at DESC, id DESC)`, which no index serves, with or without this parameter. So a call reads the school's announcement rows that match
the WHERE (the planner may use the `tenant_id` prefix of that index) and keeps the newest page by a top-N sort: the cost grows with the number
of rows the school has, not with the limit, and the new filter adds one JSON key comparison per row and makes no row cheaper to find.
Measured once on a throwaway local Postgres 16 (owner role, so no row-level security in the plan; warm cache; one school with 40,301
published rows, the newest 40,000 of them personal): the unfiltered call (what the page did before) is a Seq Scan plus top-N heapsort, 8.1 ms;
the filtered call is the same plan, 6.7 ms (301 rows kept, 40,000 removed by the filter). A school with thousands of personal notices is
therefore thousands of rows read per call, milliseconds, and it is the same read the unfiltered call already did.
**Owner note, not done here (no migration was added):** an index on `(tenant_id, created_at DESC, id DESC)` does NOT help the filtered call
in that worst case (the planner walks 40,000 personal rows to find 6 kept ones: same buffers as the scan). A partial index
`(tenant_id, created_at DESC, id DESC) WHERE audience->>'kind' <> 'user'` did: 0.04 ms in the same test. If one school ever holds hundreds
of thousands of announcement rows, add that as a new migration, and write the clause as `audience->>'kind' <> 'user'` so the planner can
prove it matches the index predicate (the shipped clause uses `IS DISTINCT FROM`, which it cannot, because it also accepts a missing kind;
the table's CHECK forbids a missing kind, so the two are the same rows). It is not needed at today's volumes.

**Web.** `apiFetchAnnouncementsData` (`packages/shared/src/api/announcementsApi.ts`) sends `published=true&exclude_personal=true&limit=5`
for the "Recently sent" list. The Supabase build does not use this endpoint and is untouched. Against an API that does not know the
parameter (an older deploy) the web call still works: the parameter is ignored and the list is as it was.

## Tests

`apps/api/test/announcements.listFilter.test.ts`: personal rows excluded and every other audience kind kept; absent, empty, false and `0`
unchanged; with `published` and with `since`; paging across a page boundary through a mix of personal and school rows (ties on `created_at`,
five limits); a cursor refused under another filter in both directions; invalid values and the parameter twice are `400`; a user without
`resource.announcement.read` is `403`; another school's rows never appear; a personal notice made through the real route is left out of the
list but is in the recipient's inbox and found by id; the answers match the OpenAPI file.

`apps/api/test/stage12.announcementInboxReadState.test.ts`: unread is `null`; a read gives a timestamp and a second read
keeps it (one row); one person's read does not show for another (including the author); paging with a small `limit` returns
the same notices in the same order as one big page, with the read state on every page; the inbox of a school the caller
does not belong to is `403`. The existing Stage 12 announcement and OpenAPI contract tests cover the response shape.
