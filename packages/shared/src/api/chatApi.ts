import type { ChatMessage, ChatPerson, ConversationSummary } from "../chat";
import { NotOnApiError } from "../capabilities";
import type { Role } from "../types";
import { apiClient } from "./client";
import { familyChatDirectory, staffDirectory, type Directory, type DirectoryPerson } from "./directoryApi";
import { isApiError } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import { POLL_MS, pollNewItems, startPolling } from "./poll";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";

/**
 * Chat on apps/api: the API side of chat.ts.
 *
 * What the API gives (apps/api/src/modules/communications/chat.ts), and what is done about the rest:
 *  - A conversation is two people. The list answers `peer_user_id`, `peer_full_name` (the other person's account name) and
 *    `peer_role` (their role in this school, null once they left), `last_message_at`, the newest message (`last_message`) and
 *    the caller's `unread_count`. The name is the staff directory's when the person may read it (a school admin, the People
 *    area: it also has the title), else the list's own `peer_full_name`, so a plain teacher sees who wrote to them, a parent
 *    included. "Someone at the school" is left only for an API that sends no name. The preview and the per-chat count come
 *    straight from the list (no request per chat); the sidebar badge is the sum of the counts over every page
 *    (apiFetchChatUnreadCount). Opening a chat marks it read (`POST .../read`), which sets its count to 0.
 *  - The people to start a chat with come from one of three reads: a parent's and a learner's from `GET /me/chat-contacts`, a
 *    person who may read the staff list (a school admin, the People area) from `GET /staff`, and everyone else (a plain teacher,
 *    a driver, the office) from `GET /chat/contacts`: the other active staff-role members, by name and role only. A plain teacher
 *    also gets the parents of the learners in the classes they teach from `GET /me/teaching/chat-parents` (owner decision of
 *    4 Dec 2026), each with a reason ("Parent of Amina Ochieng (Form 1 East)") as the picker's subtitle; the read is not made
 *    for someone whose permission list lacks `resource.teaching.read`. Who may talk to whom is `may_talk` on the server: staff
 *    with staff, a parent with the school office or with a teacher of their child; a refused pair is a 403 on the first message.
 *    A learner is not listed for a teacher (a teacher answers a chat a learner started: docs/web-on-api/chats-notices-messages.md,
 *    finding 29).
 *  - A message is text only (no files), newest first when listed, with no `since`: a thread is the newest 1,000 messages, and
 *    polling asks for the newest 50.
 *  - Nobody can read a chat they are not in, the office included: there is no oversight read.
 *  - There is no realtime, so `subscribeChatMessages` polls (poll.ts).
 */

type ApiConversation = components["schemas"]["ChatConversation"];
type ApiMessage = components["schemas"]["ChatMessage"];

export const UNKNOWN_PERSON = "Someone at the school";
/** The thread opens on the newest this many messages, as Supabase's thread read stopped at 1,000. */
export const THREAD_MESSAGES = 1_000;
/** A poll of an open thread asks for this many newest messages. */
export const POLL_MESSAGES = 50;

export function messageFromApi(m: ApiMessage): ChatMessage {
  return {
    id: m.id,
    conversationId: m.conversation_id,
    senderId: m.sender_id,
    body: m.body,
    filePath: null,
    fileName: null,
    mimeType: null,
    sizeBytes: null,
    createdAt: m.created_at,
  };
}

/**
 * The other person of a chat: the staff directory's record when the caller may read it (the admin path, unchanged), else what the
 * conversation itself says (`peer_full_name`, `peer_role`). `name` is null when neither knows. A peer who has left the school has
 * no `peer_role`; the role then falls back to "staff", as it always has when nothing says.
 */
function peerOf(c: ApiConversation, person: DirectoryPerson | undefined): { name: string | null; role: Role } {
  return { name: person?.name ?? (c.peer_full_name || null), role: person?.role ?? c.peer_role ?? "staff" };
}

function conversationFrom(c: ApiConversation, person: DirectoryPerson | undefined): ConversationSummary {
  const peer = peerOf(c, person);
  return {
    id: c.id,
    otherId: c.peer_user_id ?? "",
    otherName: peer.name ?? UNKNOWN_PERSON,
    otherRole: peer.role,
    otherAvatarUrl: null,
    lastMessageAt: c.last_message_at ?? null,
    lastBody: c.last_message?.body ?? null,
    lastSenderId: c.last_message?.sender_id ?? null,
    unread: c.unread_count ?? 0,
    canReply: true,
    nameKnown: peer.name !== null,
  };
}

async function conversationPage(tenantId: string, cursor: string | undefined, signal?: AbortSignal, poll = false) {
  return apiClient().get("/v1/tenants/{tenantId}/chat/conversations", {
    path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId, signal, poll,
  });
}

/** Every conversation of the caller, newest activity first (the order the API gives). */
async function listConversations(tenantId: string): Promise<ApiConversation[]> {
  const all: ApiConversation[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const r = await conversationPage(tenantId, cursor);
    all.push(...r.conversations);
    cursor = r.page.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return all;
}

async function newestMessages(tenantId: string, conversationId: string, limit: number, signal?: AbortSignal, poll = false): Promise<ApiMessage[]> {
  const r = await apiClient().get("/v1/tenants/{tenantId}/chat/conversations/{conversationId}/messages", {
    path: { tenantId, conversationId }, query: { limit }, tenantId, signal, poll,
  });
  return r.messages;
}

/** A parent's and a learner's list of people is `GET /me/chat-contacts` (the school's administrators and the teachers of their own child or class); everyone else's is the staff list. */
function chatDirectoryFor(tenantId: string, role?: Role): Promise<Directory | null> {
  return role === "parent" || role === "student" ? familyChatDirectory(tenantId) : staffDirectory(tenantId);
}

export async function apiFetchMyConversations(role?: Role): Promise<ConversationSummary[]> {
  const tenantId = activeTenantId();
  const [conversations, directory] = await Promise.all([listConversations(tenantId), chatDirectoryFor(tenantId, role)]);
  return conversations.map((c) => conversationFrom(c, c.peer_user_id ? directory?.get(c.peer_user_id) : undefined));
}

/**
 * The sidebar badge: every message the caller has not read, over all their chats (what Supabase's `my_chat_unread_count` counts).
 * It is the sum of `unread_count` over every page of the list; the caller's own messages never count.
 */
export async function apiFetchChatUnreadCount(): Promise<number> {
  const conversations = await listConversations(activeTenantId());
  return conversations.reduce((sum, c) => sum + (c.unread_count ?? 0), 0);
}

export interface ApiChatContact {
  userId: string;
  name: string;
  role: Role;
  /** The picker's subtitle: a staff member's job title, or, for a parent a teacher may chat with, why ("Parent of Amina Ochieng (Form 1 East)"). */
  title: string | null;
}

/**
 * `GET /chat/contacts`: for someone with a staff role in the school who may not read the staff list (a plain teacher), the other
 * active staff-role members by name and role, nothing else (no e-mail, phone or title). The server applies the staff-to-staff rule
 * of `may_talk`, so no one is listed whom a chat would be refused. It asks for no permission, so it is never a refused read.
 */
async function staffChatContacts(tenantId: string, me: string | undefined): Promise<ApiChatContact[]> {
  const rows = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/chat/contacts", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.contacts, page: r.page };
  });
  return rows
    .filter((c) => c.user_id !== me)
    .map((c) => ({ userId: c.user_id, name: c.full_name, role: c.role, title: null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `GET /me/teaching/chat-parents`: the parents of the learners in the classes the caller teaches, whom `may_talk` lets them chat
 * with, by name, with the reason as the subtitle (no e-mail, phone or login id). Only a teacher is asked (office staff and drivers
 * are never given parents), and only when the permission list says they hold `resource.teaching.read`, so it is never a refused
 * read; a teacher who teaches nothing gets an empty list. When the permission list cannot be read, or an API that does not have the
 * route yet answers 404, there are no parents and the colleagues still show; any other failure is the server's own error.
 */
async function teacherParentContacts(tenantId: string, role: Role | undefined): Promise<ApiChatContact[]> {
  if (role !== undefined && role !== "teacher") return [];
  try {
    if (!(await permissionCodes(tenantId)).includes("resource.teaching.read")) return [];
  } catch {
    return [];
  }
  let rows: Array<components["schemas"]["TeacherChatParent"]>;
  try {
    rows = await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/me/teaching/chat-parents", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.parents, page: r.page };
    });
  } catch (err) {
    if (isApiError(err) && err.status === 404) return [];
    throw err;
  }
  return rows.map((p) => ({ userId: p.user_id, name: p.full_name, role: "parent" as Role, title: p.reason })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The people this person may start a chat with, other than themselves: a parent's and a learner's from `/me/chat-contacts`, a person
 * who may read the staff list from it (the staff who have an active account), everyone else from `/chat/contacts`, and a plain
 * teacher also the parents of their learners (`/me/teaching/chat-parents`, after the colleagues).
 */
export async function apiFetchChatContacts(role?: Role): Promise<ApiChatContact[]> {
  const tenantId = activeTenantId();
  const me = apiClient().session()?.userId;
  const directory = await chatDirectoryFor(tenantId, role);
  if (!directory) {
    const [colleagues, parents] = await Promise.all([staffChatContacts(tenantId, me), teacherParentContacts(tenantId, role)]);
    return [...colleagues, ...parents.filter((p) => p.userId !== me)];
  }
  return [...directory.values()]
    .filter((p) => p.active && p.userId !== me)
    .map((p) => ({ userId: p.userId, name: p.name, role: p.role, title: p.title }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function apiStartConversation(peerUserId: string): Promise<string> {
  const tenantId = activeTenantId();
  const r = await apiClient().post("/v1/tenants/{tenantId}/chat/conversations", { path: { tenantId }, body: { peer_user_id: peerUserId }, tenantId });
  return r.conversation.id;
}

/** The other person of a chat. (The API has no "one conversation" read, so this finds it in the caller's list.) */
export async function apiFetchConversationPeople(conversationId: string, role?: Role): Promise<ChatPerson[]> {
  const tenantId = activeTenantId();
  const [conversations, directory] = await Promise.all([listConversations(tenantId), chatDirectoryFor(tenantId, role)]);
  const c = conversations.find((x) => x.id === conversationId);
  if (!c?.peer_user_id) return [];
  const peer = peerOf(c, directory?.get(c.peer_user_id));
  return [{ profileId: c.peer_user_id, name: peer.name ?? UNKNOWN_PERSON, role: peer.role, avatarUrl: null }];
}

/** The newest THREAD_MESSAGES messages, oldest first. */
export async function apiFetchChatMessages(conversationId: string): Promise<ChatMessage[]> {
  const tenantId = activeTenantId();
  const all: ApiMessage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50 && all.length < THREAD_MESSAGES; i++) {
    const r = await apiClient().get("/v1/tenants/{tenantId}/chat/conversations/{conversationId}/messages", {
      path: { tenantId, conversationId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    all.push(...r.messages);
    cursor = r.page.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return all.slice(0, THREAD_MESSAGES).reverse().map(messageFromApi);
}

export async function apiSendChatMessage(conversationId: string, body: string | null, hasFile: boolean): Promise<ChatMessage> {
  if (hasFile) throw new NotOnApiError("Sending a file in a chat");
  const text = body?.trim();
  if (!text) throw new Error("Write a message first.");
  const tenantId = activeTenantId();
  const r = await apiClient().post("/v1/tenants/{tenantId}/chat/conversations/{conversationId}/messages", {
    path: { tenantId, conversationId }, body: { body: text }, tenantId,
  });
  return messageFromApi(r.message);
}

export async function apiMarkConversationRead(conversationId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().post("/v1/tenants/{tenantId}/chat/conversations/{conversationId}/read", { path: { tenantId, conversationId }, tenantId });
}

// ---------------------------------------------------------------- polling

/** One open thread: its newest messages every few seconds. The first answer is reported too, so a message that came in while the thread was loading is not lost; a thread ignores the ones it has. */
export function apiPollThread(conversationId: string, onInsert: (m: ChatMessage) => void): () => void {
  const tenantId = activeTenantId();
  return pollNewItems(
    async (signal) => (await newestMessages(tenantId, conversationId, POLL_MESSAGES, signal, true)).reverse().map(messageFromApi),
    (m) => m.id,
    onInsert,
    { intervalMs: POLL_MS.thread, emitFirst: true },
  );
}

/**
 * Any chat of the school's caller: when a conversation's `last_message_at` moves, its newest message is read and
 * reported. Used by the chat list, which only wants to reload.
 */
export function apiPollActivity(tenantId: string, onInsert: (m: ChatMessage) => void): () => void {
  let known: Map<string, string | null> | null = null;
  return startPolling(async (signal) => {
    const page = await conversationPage(tenantId, undefined, signal, true);
    const next = new Map(page.conversations.map((c) => [c.id, c.last_message_at ?? null] as const));
    if (known) {
      for (const c of page.conversations) {
        if (!c.last_message_at || known.get(c.id) === c.last_message_at) continue;
        const [latest] = await newestMessages(tenantId, c.id, 1, signal, true);
        if (signal.aborted) return;
        if (latest) onInsert(messageFromApi(latest));
      }
    }
    known = next;
  }, { intervalMs: POLL_MS.live });
}
