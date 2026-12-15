import type { Tx } from "../../db/sql.js";
import { forbidden, notFound, validationError } from "../../http/errors.js";
import type { PageInfo } from "../../http/pagination.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { recordSecurityEvent } from "../audit/audit.js";

export interface Conversation {
  id: string;
  tenant_id: string;
  pair_key: string;
  created_by: string | null;
  created_at: string;
  last_message_at: string | null;
  peer_user_id?: string;
  /** List only (docs/TEACHER-READS.md): the other person's account name, and their role here (null once they have left). */
  peer_full_name?: string;
  peer_role?: string | null;
  /** List only (W1.10e): messages from the other person that I have not read (newer than my `last_read_at`; mine never count). */
  unread_count?: number;
  /** List only (W1.10e): the newest message in the chat, `null` while it is empty. */
  last_message?: ConversationLastMessage | null;
}

export interface ConversationLastMessage {
  id: string;
  sender_id: string;
  body: string;
  created_at: string;
}

/** Roles that `may_talk` lets talk with every other staff role (staff-to-staff). */
const STAFF_CHAT_ROLES = ["school_admin", "teacher", "driver", "staff"] as const;

export interface ChatContact {
  user_id: string;
  full_name: string;
  role: (typeof STAFF_CHAT_ROLES)[number];
}

/**
 * Who a staff member may start a chat with (docs/TEACHER-READS.md): every other staff-role member of this school whose
 * account is active (the staff-to-staff rule of `may_talk`, which every chat write checks again). Empty for any other caller:
 * a parent's list is `/me/chat-contacts`; parents are not listed for staff (guardian identities, FIG-1614).
 */
export async function listStaffChatContacts(
  tx: Tx,
  input: { tenantId: string; userId: string; callerRole: string | null; page: PageInput },
): Promise<{ contacts: ChatContact[]; page: PageInfo }> {
  if (!input.callerRole || !(STAFF_CHAT_ROLES as readonly string[]).includes(input.callerRole)) {
    return { contacts: [], page: { next_cursor: null, limit: input.page.limit } };
  }
  const res = await pageQuery<{ id: string; full_name: string; role: ChatContact["role"] }>(
    tx,
    `SELECT u.id, u.full_name, m.role::text AS role
       FROM school_memberships m
       JOIN users u ON u.id = m.user_id AND u.status = 'active'
      WHERE m.tenant_id = $1 AND m.archived_at IS NULL AND m.user_id <> $2
        AND m.role::text = ANY($3::text[])`,
    [input.tenantId, input.userId, [...STAFF_CHAT_ROLES]],
    { name: "chat_staff_contacts", expr: "lower(q.full_name)", type: "text", dir: "asc" },
    input.page,
  );
  return { contacts: res.rows.map((r) => ({ user_id: r.id, full_name: r.full_name, role: r.role })), page: res.page };
}

export interface TeacherChatParent {
  user_id: string;
  full_name: string;
  role: "parent";
  /** The learner(s) of the caller's classes, and the class(es), that connect this parent to the caller (at most three named). */
  reason: string;
}

/**
 * The parents a teacher may start a chat with (owner decision of 4 Dec 2026, docs/CHAT-CONTACTS.md): the accounts `may_talk`
 * allows the caller to talk with as a teacher of their child, by the same rule, read in ONE place: the definer function
 * `teacher_chat_parents()` (migration 147), because the parent's login link (`guardian_accounts`) is owner-only. It is empty for
 * a caller who is not a teacher of this school or who teaches no class with a parent account; it names only the learners of the
 * caller's own classes, and returns no e-mail, phone, address or login id. The route checks `resource.teaching.read`.
 */
export async function listTeacherChatParents(
  tx: Tx,
  input: { tenantId: string; userId: string; page: PageInput },
): Promise<{ contacts: TeacherChatParent[]; page: PageInfo }> {
  // The two comparisons bind the school and the caller into the cursor's fingerprint (a cursor of another teacher or school is refused).
  const res = await pageQuery<{ id: string; full_name: string; reason: string }>(
    tx,
    `SELECT p.parent_user_id AS id, p.parent_full_name AS full_name, p.reason
       FROM public.teacher_chat_parents() p
      WHERE $1::uuid = public.app_current_tenant_id() AND $2::uuid = public.app_current_user_id()`,
    [input.tenantId, input.userId],
    { name: "chat_teacher_parents", expr: "lower(q.full_name)", type: "text", dir: "asc" },
    input.page,
  );
  return {
    contacts: res.rows.map((r) => ({ user_id: r.id, full_name: r.full_name, role: "parent" as const, reason: r.reason })),
    page: res.page,
  };
}

export interface ChatMessage {
  id: string;
  tenant_id: string;
  conversation_id: string;
  sender_id: string;
  body: string;
  created_at: string;
}

export async function assertMayTalk(tx: Tx, tenantId: string, a: string, b: string): Promise<void> {
  const res = await tx.query<{ ok: boolean }>(`SELECT public.may_talk($1, $2, $3) AS ok`, [tenantId, a, b]);
  if (!res.rows[0]?.ok) throw forbidden("These users may not chat");
}

export async function startConversation(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; peerUserId: string },
): Promise<Conversation> {
  if (input.actorUserId === input.peerUserId) throw validationError("Cannot start a conversation with yourself");
  await assertMayTalk(tx, input.tenantId, input.actorUserId, input.peerUserId);
  const keyRes = await tx.query<{ k: string }>(`SELECT public.chat_pair_key($1, $2) AS k`, [
    input.actorUserId,
    input.peerUserId,
  ]);
  const pairKey = keyRes.rows[0]!.k;
  const existing = await tx.query<Conversation>(
    `SELECT id, tenant_id, pair_key, created_by, created_at, last_message_at
       FROM conversations WHERE tenant_id = $1 AND pair_key = $2`,
    [input.tenantId, pairKey],
  );
  if (existing.rows[0]) {
    await tx.query(
      `INSERT INTO conversation_members (conversation_id, tenant_id, user_id)
       VALUES ($1, $2, $3), ($1, $2, $4)
       ON CONFLICT (conversation_id, user_id) DO NOTHING`,
      [existing.rows[0].id, input.tenantId, input.actorUserId, input.peerUserId],
    );
    return { ...existing.rows[0], peer_user_id: input.peerUserId };
  }

  const conv = await tx.query<Conversation>(
    `INSERT INTO conversations (tenant_id, pair_key, created_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, pair_key) DO NOTHING
     RETURNING id, tenant_id, pair_key, created_by, created_at, last_message_at`,
    [input.tenantId, pairKey, input.actorUserId],
  );
  let row = conv.rows[0];
  const createdNow = Boolean(row);
  if (!row) {
    const raced = await tx.query<Conversation>(
      `SELECT id, tenant_id, pair_key, created_by, created_at, last_message_at
         FROM conversations WHERE tenant_id = $1 AND pair_key = $2`,
      [input.tenantId, pairKey],
    );
    row = raced.rows[0]!;
  }
  await tx.query(
    `INSERT INTO conversation_members (conversation_id, tenant_id, user_id)
     VALUES ($1, $2, $3), ($1, $2, $4)
     ON CONFLICT (conversation_id, user_id) DO NOTHING`,
    [row.id, input.tenantId, input.actorUserId, input.peerUserId],
  );
  if (createdNow) {
    await recordSecurityEvent(tx, {
      eventType: "communications.chat.started",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { conversationId: row.id, peerUserId: input.peerUserId },
    });
  }
  return { ...row, peer_user_id: input.peerUserId };
}

export async function listMyConversations(
  tx: Tx,
  input: { tenantId: string; userId: string; limit: number; rawCursor?: unknown; since?: string | null },
): Promise<{ conversations: Conversation[]; page: PageInfo }> {
  const page: PageInput = { limit: input.limit, rawCursor: input.rawCursor };
  // Poll filter (FIG-1875): a conversation "changed" when its last message was sent or when the caller last marked it read (that is what
  // moves `unread_count`). Added only when asked, so the query text, and every cursor already issued, are unchanged without `since`.
  const params: unknown[] = [input.tenantId, input.userId];
  let sinceSql = "";
  if (input.since) {
    params.push(input.since);
    sinceSql = ` AND greatest(coalesce(c.last_message_at, c.created_at), m.last_read_at) >= $${params.length}::timestamptz`;
  }
  // Two lateral lookups per conversation, both on chat_messages_conv_time_idx (conversation_id, created_at): the newest message
  // and the count of the peer's messages newer than my last_read_at (all of them while it is null). One statement, no N+1.
  const inner = `SELECT c.id, c.tenant_id, c.pair_key, c.created_by, c.created_at, c.last_message_at,
            coalesce(c.last_message_at, c.created_at) AS sort_ts,
            m2.user_id AS peer_user_id, pu.full_name AS peer_full_name, pm.role::text AS peer_role,
            un.n AS unread_count,
            lm.id AS lm_id, lm.sender_id AS lm_sender_id, lm.body AS lm_body, lm.created_at AS lm_created_at
       FROM conversations c
       JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = $2
       JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id <> $2
       JOIN users pu ON pu.id = m2.user_id
       LEFT JOIN school_memberships pm ON pm.tenant_id = c.tenant_id AND pm.user_id = m2.user_id AND pm.archived_at IS NULL
       LEFT JOIN LATERAL (
         SELECT x.id, x.sender_id, x.body, x.created_at
           FROM chat_messages x
          WHERE x.tenant_id = c.tenant_id AND x.conversation_id = c.id
          ORDER BY x.created_at DESC, x.id DESC
          LIMIT 1
       ) lm ON true
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS n
           FROM chat_messages y
          WHERE y.tenant_id = c.tenant_id AND y.conversation_id = c.id AND y.sender_id <> $2
            AND (m.last_read_at IS NULL OR y.created_at > m.last_read_at)
       ) un ON true
      WHERE c.tenant_id = $1${sinceSql}`;
  type Row = Conversation & {
    peer_user_id: string;
    sort_ts: string;
    unread_count: number;
    lm_id: string | null;
    lm_sender_id: string | null;
    lm_body: string | null;
    lm_created_at: string | null;
  };
  const res = await pageQuery<Row>(
    tx,
    inner,
    params,
    {
      name: "chat_conversations_activity_desc",
      expr: "q.sort_ts",
      type: "timestamptz",
      dir: "desc",
    },
    page,
  );
  const conversations = res.rows.map(
    ({ page_key: _pk, sort_ts: _st, lm_id, lm_sender_id, lm_body, lm_created_at, ...rest }): Conversation => ({
      ...rest,
      last_message:
        lm_id && lm_sender_id && lm_body !== null && lm_created_at
          ? { id: lm_id, sender_id: lm_sender_id, body: lm_body, created_at: lm_created_at }
          : null,
    }),
  );
  return { conversations, page: res.page };
}

async function assertMember(tx: Tx, tenantId: string, conversationId: string, userId: string): Promise<void> {
  const res = await tx.query(
    `SELECT 1 FROM conversation_members WHERE tenant_id = $1 AND conversation_id = $2 AND user_id = $3`,
    [tenantId, conversationId, userId],
  );
  if (!res.rows[0]) throw notFound("Conversation not found");
}

export async function listMessages(
  tx: Tx,
  input: { tenantId: string; conversationId: string; userId: string; limit: number; rawCursor?: unknown; since?: string | null },
): Promise<{ messages: ChatMessage[]; page: PageInfo }> {
  await assertMember(tx, input.tenantId, input.conversationId, input.userId);
  const page: PageInput = { limit: input.limit, rawCursor: input.rawCursor };
  // Poll filter (FIG-1875): a message never changes after it is sent (the application may only SELECT and INSERT), so `created_at` is
  // the whole story. Only added when asked: without `since` the query and its cursors are as before.
  const params: unknown[] = [input.tenantId, input.conversationId];
  let sinceSql = "";
  if (input.since) {
    params.push(input.since);
    sinceSql = ` AND created_at >= $3::timestamptz`;
  }
  const inner = `SELECT id, tenant_id, conversation_id, sender_id, body, created_at
       FROM chat_messages
      WHERE tenant_id = $1 AND conversation_id = $2${sinceSql}`;
  const res = await pageQuery<ChatMessage>(
    tx,
    inner,
    params,
    {
      name: "chat_messages_created_desc",
      expr: "q.created_at",
      type: "timestamptz",
      dir: "desc",
    },
    page,
  );
  const messages = res.rows.map(({ page_key: _pk, ...rest }) => rest);
  return { messages, page: res.page };
}

export async function sendMessage(
  tx: Tx,
  input: { tenantId: string; conversationId: string; senderId: string; body: string },
): Promise<ChatMessage> {
  await assertMember(tx, input.tenantId, input.conversationId, input.senderId);
  const peer = await tx.query<{ user_id: string }>(
    `SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id <> $2`,
    [input.conversationId, input.senderId],
  );
  const peerId = peer.rows[0]?.user_id;
  if (!peerId) throw notFound("Conversation not found");
  await assertMayTalk(tx, input.tenantId, input.senderId, peerId);

  const body = input.body.trim();
  if (!body) throw validationError("body is required");
  const res = await tx.query<ChatMessage>(
    `INSERT INTO chat_messages (tenant_id, conversation_id, sender_id, body)
     VALUES ($1, $2, $3, $4)
     RETURNING id, tenant_id, conversation_id, sender_id, body, created_at`,
    [input.tenantId, input.conversationId, input.senderId, body],
  );
  await tx.query(`UPDATE conversations SET last_message_at = now() WHERE tenant_id = $1 AND id = $2`, [
    input.tenantId,
    input.conversationId,
  ]);
  return res.rows[0]!;
}

export async function markConversationRead(
  tx: Tx,
  input: { tenantId: string; conversationId: string; userId: string },
): Promise<void> {
  await assertMember(tx, input.tenantId, input.conversationId, input.userId);
  await tx.query(
    `UPDATE conversation_members SET last_read_at = now()
      WHERE tenant_id = $1 AND conversation_id = $2 AND user_id = $3`,
    [input.tenantId, input.conversationId, input.userId],
  );
}
