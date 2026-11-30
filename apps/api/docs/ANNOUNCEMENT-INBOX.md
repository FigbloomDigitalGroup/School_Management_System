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

## Tests

`apps/api/test/stage12.announcementInboxReadState.test.ts`: unread is `null`; a read gives a timestamp and a second read
keeps it (one row); one person's read does not show for another (including the author); paging with a small `limit` returns
the same notices in the same order as one big page, with the read state on every page; the inbox of a school the caller
does not belong to is `403`. The existing Stage 12 announcement and OpenAPI contract tests cover the response shape.
