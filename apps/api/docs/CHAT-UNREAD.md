# Chat: unread count and last message on the conversation list (W1.10e)

Roadmap slice `Chat.unreadCounts` (`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, W1.10). API only; no database change.

## What changed

`GET /v1/tenants/{tenantId}/chat/conversations` (any member; own conversations only, as before) adds two fields to
every conversation in the list:

| Field | Meaning |
| --- | --- |
| `unread_count` | integer, 0 or more: messages the **other person** sent that the caller has not read. A message counts when it is newer than the caller's `conversation_members.last_read_at`; while that is `null` (never read) every message from the peer counts. The caller's own messages never count. |
| `last_message` | `{ id, sender_id, body, created_at }` for the newest message in the chat (any sender, body as stored), or `null` while the chat has no messages. |

Both are list-only, like `peer_full_name` and `peer_role`: `POST /chat/conversations` (open a chat) answers the old shape
and does not carry them. Nothing existing was removed or renamed.

`POST /chat/conversations/{conversationId}/read` (already live) is what moves the count back to 0: it sets the caller's
`last_read_at = now()`. A message created in the same instant as the read counts as read (the comparison is strictly
"newer than").

## How it is read

One statement, no per-chat queries. `listMyConversations` joins two `LATERAL` lookups on `chat_messages`, both served by
`chat_messages_conv_time_idx (conversation_id, created_at)`: the newest row, and a `count(*)` of the peer's rows newer than
`last_read_at`. The cursor still pages on `coalesce(last_message_at, created_at)`, so the order and the cursor are unchanged.

The migrations already give `figbloom_app` what this needs (`SELECT` on `chat_messages` and `conversation_members`,
`UPDATE (last_read_at)` only: `053_chat_text.sql`, `060_stage12_13_grants_hardening.sql`), and both tables keep their
tenant row-level security, so a caller only ever counts messages in their own school's chats.

## For the web half (not done yet)

`packages/shared` `chatCapabilities().unreadCounts` stays `false` on the API build until the web PR reads these two fields
(menu badge, bold name, count on a chat, last-message preview). A chat's total for a menu badge is the sum of `unread_count`
over the pages; there is no separate total endpoint.

## Not covered

- A deleted or edited message: `chat_messages` has no update or delete grant, so none can happen.
- A count above the first page: the count is per conversation, so a person with more chats than one page sums pages for the
  menu badge (the same limit the web already lives with for notices).
