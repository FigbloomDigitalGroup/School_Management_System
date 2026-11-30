import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";

interface ListedConversation {
  id: string;
  peer_user_id: string;
  peer_full_name: string;
  unread_count: number;
  last_message: { id: string; sender_id: string; body: string; created_at: string } | null;
}

interface ConversationList {
  conversations: ListedConversation[];
  page: { next_cursor: string | null };
}

/** W1.10e: the conversation list carries an unread count and the newest message (docs/CHAT-UNREAD.md). */
describe("Chat unread counts and last message on the conversation list", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let adminToken: string;
  let teacherToken: string;
  let teacherBToken: string;
  let staffToken: string;
  let staffId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    // A third staff member (same password as the others), so the admin has two chats with independent counts.
    staffId = randomUUID();
    await ctx.pool.query(
      `INSERT INTO users (id, email, password_hash, full_name, status)
       SELECT $1, NULL, password_hash, 'Staff C', 'active' FROM users WHERE id = $2`,
      [staffId, ids.teacherA],
    );
    await ctx.pool.query(
      `INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'staff', 'ST-0001')`,
      [staffId, ids.tenantA],
    );
    adminToken = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/login/email",
        payload: { email: "admin-a@example.com", password: PASSWORD },
      })
    ).json().token;
    const loginId = async (tenantId: string, id: string) =>
      (
        await ctx.app.inject({
          method: "POST",
          url: "/v1/auth/login/login-id",
          payload: { tenantId, loginId: id, password: PASSWORD },
        })
      ).json().token as string;
    teacherToken = await loginId(ids.tenantA, "TC-0001");
    teacherBToken = await loginId(ids.tenantB, "TC-0001");
    staffToken = await loginId(ids.tenantA, "ST-0001");
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  const hdr = (token: string, tenantId: string = ids.tenantA) => ({
    authorization: `Bearer ${token}`,
    "x-tenant-id": tenantId,
  });

  async function open(token: string, peer: string): Promise<string> {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/chat/conversations`,
      headers: hdr(token),
      payload: { peer_user_id: peer },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().conversation.id as string;
  }

  async function say(token: string, conversationId: string, body: string): Promise<string> {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/chat/conversations/${conversationId}/messages`,
      headers: hdr(token),
      payload: { body },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().message.id as string;
  }

  async function markRead(token: string, conversationId: string): Promise<void> {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/chat/conversations/${conversationId}/read`,
      headers: hdr(token),
    });
    expect(res.statusCode, res.body).toBe(204);
  }

  async function list(token: string, query = ""): Promise<ConversationList> {
    const res = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/chat/conversations${query}`,
      headers: hdr(token),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as ConversationList;
  }

  const byId = (rows: ListedConversation[], id: string) => rows.find((c) => c.id === id)!;

  it("an empty chat has no last message and nothing unread", async () => {
    const id = await open(adminToken, ids.teacherA);
    const mine = byId((await list(adminToken)).conversations, id);
    expect(mine.unread_count).toBe(0);
    expect(mine.last_message).toBeNull();
    // Opening a chat still answers the old shape (the new fields are list-only).
    const again = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/chat/conversations`,
      headers: hdr(teacherToken),
      payload: { peer_user_id: ids.adminA },
    });
    expect(again.json().conversation).not.toHaveProperty("unread_count");
    expect(again.json().conversation).not.toHaveProperty("last_message");
  });

  it("counts the peer's messages until the caller reads, never the caller's own, and follows the newest message", async () => {
    const id = await open(adminToken, ids.teacherA);
    await say(adminToken, id, "Assembly at 8.");
    const lastId = await say(adminToken, id, "Please confirm.");

    // The teacher has read nothing: both of the admin's messages count (last_read_at is null).
    const teacherView = byId((await list(teacherToken)).conversations, id);
    expect(teacherView.unread_count).toBe(2);
    expect(teacherView.last_message).toMatchObject({ id: lastId, sender_id: ids.adminA, body: "Please confirm." });
    expect(new Date(teacherView.last_message!.created_at).toString()).not.toBe("Invalid Date");
    // The sender's own messages are not unread for them, though the preview is the same message.
    const adminView = byId((await list(adminToken)).conversations, id);
    expect(adminView.unread_count).toBe(0);
    expect(adminView.last_message?.id).toBe(lastId);

    // Reading sets it to 0 for the reader only.
    await markRead(teacherToken, id);
    expect(byId((await list(teacherToken)).conversations, id).unread_count).toBe(0);
    expect(byId((await list(adminToken)).conversations, id).unread_count).toBe(0);

    // A reply is unread for the admin, not for the teacher who wrote it; a new message after a read counts again.
    const replyId = await say(teacherToken, id, "Confirmed.");
    expect(byId((await list(adminToken)).conversations, id)).toMatchObject({
      unread_count: 1,
      last_message: { id: replyId, sender_id: ids.teacherA, body: "Confirmed." },
    });
    expect(byId((await list(teacherToken)).conversations, id).unread_count).toBe(0);
    await markRead(adminToken, id);
    expect(byId((await list(adminToken)).conversations, id).unread_count).toBe(0);
  });

  it("counts each chat on its own", async () => {
    const withTeacher = await open(adminToken, ids.teacherA);
    const withStaff = await open(adminToken, staffId);
    await markRead(adminToken, withTeacher);
    await markRead(adminToken, withStaff);
    await say(teacherToken, withTeacher, "One from the teacher.");
    await say(staffToken, withStaff, "First from staff.");
    await say(staffToken, withStaff, "Second from staff.");
    await say(staffToken, withStaff, "Third from staff.");

    const rows = (await list(adminToken)).conversations;
    expect(byId(rows, withTeacher).unread_count).toBe(1);
    expect(byId(rows, withStaff).unread_count).toBe(3);
    expect(byId(rows, withStaff).last_message?.body).toBe("Third from staff.");
    expect(byId(rows, withStaff).peer_full_name).toBe("Staff C");

    await markRead(adminToken, withStaff);
    const after = (await list(adminToken)).conversations;
    expect(byId(after, withStaff).unread_count).toBe(0);
    expect(byId(after, withTeacher).unread_count).toBe(1);
  });

  it("keeps cursor paging working with the new columns", async () => {
    const all = (await list(adminToken)).conversations;
    expect(all.length).toBeGreaterThanOrEqual(2);
    const first = await list(adminToken, "?limit=1");
    expect(first.conversations).toHaveLength(1);
    expect(first.page.next_cursor).toBeTruthy();
    const second = await list(adminToken, `?limit=1&cursor=${encodeURIComponent(first.page.next_cursor!)}`);
    expect(second.conversations).toHaveLength(1);
    expect(second.conversations[0]!.id).not.toBe(first.conversations[0]!.id);
    // Each page row carries the same counts as the unpaged list.
    for (const row of [first.conversations[0]!, second.conversations[0]!]) {
      const full = byId(all, row.id);
      expect(row.unread_count).toBe(full.unread_count);
      expect(row.last_message?.id).toBe(full.last_message?.id);
    }
  });

  it("does not show another school's chats or counts", async () => {
    // A teacher of school B sees none of school A's chats in school B, and is refused school A's list.
    const own = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantB}/chat/conversations`,
      headers: hdr(teacherBToken, ids.tenantB),
    });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().conversations).toEqual([]);
    const other = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantA}/chat/conversations`,
      headers: hdr(teacherBToken, ids.tenantA),
    });
    expect(other.statusCode).toBeGreaterThanOrEqual(400);
  });
});
