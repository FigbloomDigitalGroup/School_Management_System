import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type InboxItem = { id: string; subject: string; read_at: string | null; published_at: string | null };

const PASSWORD = "correct-horse-battery";

/** W1.10d: the announcement inbox says when the signed-in user first marked each notice read (null until they do). */
describe("Announcement inbox read state (W1.10d)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  let adminToken: string;
  let teacherToken: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const admin = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/email",
      payload: { email: "admin-a@example.com", password: PASSWORD },
    });
    expect(admin.statusCode).toBe(200);
    adminToken = admin.json().token as string;
    const teacher = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/login-id",
      payload: { tenantId: ids.tenantA, loginId: "TC-0001", password: PASSWORD },
    });
    expect(teacher.statusCode).toBe(200);
    teacherToken = teacher.json().token as string;
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  function headers(token: string, tenant = ids.tenantA) {
    return { authorization: `Bearer ${token}`, "x-tenant-id": tenant };
  }

  async function publishNotice(subject: string): Promise<string> {
    const created = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/communications/announcements`,
      headers: headers(adminToken),
      payload: { subject, body: `${subject} body`, audience: { kind: "whole_school" }, channels: ["in_app"] },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().announcement.id as string;
    const pub = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/communications/announcements/${id}/publish`,
      headers: headers(adminToken),
    });
    expect(pub.statusCode, pub.body).toBe(200);
    return id;
  }

  async function markRead(token: string, id: string) {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/communications/announcements/${id}/read`,
      headers: headers(token),
    });
    expect(res.statusCode, res.body).toBe(204);
  }

  /** Every inbox page, in order (the inbox is shared with other tests in the school, so callers look their notices up by id). */
  async function readInbox(token: string, limit = 50): Promise<InboxItem[]> {
    const all: InboxItem[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const res: Awaited<ReturnType<typeof ctx.app.inject>> = await ctx.app.inject({
        method: "GET",
        url: `/v1/tenants/${ids.tenantA}/communications/announcements/inbox?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        headers: headers(token),
      });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { announcements: InboxItem[]; page: { next_cursor: string | null } };
      all.push(...body.announcements);
      cursor = body.page.next_cursor;
      if (!cursor) break;
    }
    return all;
  }

  function find(items: InboxItem[], id: string): InboxItem {
    const item = items.find((a) => a.id === id);
    expect(item, `notice ${id} should be in the inbox`).toBeTruthy();
    return item!;
  }

  it("is null until the person marks the notice read, then a timestamp that a second read does not move", async () => {
    const id = await publishNotice("Read state: first read wins");

    const before = find(await readInbox(teacherToken), id);
    expect(before.read_at).toBeNull();
    expect(Object.keys(before)).toContain("read_at");

    await markRead(teacherToken, id);
    const first = find(await readInbox(teacherToken), id);
    expect(first.read_at).toBeTruthy();
    expect(Number.isNaN(Date.parse(first.read_at!))).toBe(false);

    await new Promise((r) => setTimeout(r, 25));
    await markRead(teacherToken, id);
    const second = find(await readInbox(teacherToken), id);
    expect(second.read_at).toBe(first.read_at);

    const rows = await ctx.pool.query(
      `SELECT 1 FROM communications_announcement_reads WHERE announcement_id = $1`,
      [id],
    );
    expect(rows.rowCount).toBe(1);
  });

  it("shows only the caller's own read time: another person's read never leaks, and the author's own notice starts unread", async () => {
    const id = await publishNotice("Read state: per person");

    // The author (admin) has not marked their own notice read.
    expect(find(await readInbox(adminToken), id).read_at).toBeNull();

    // The teacher reading it does not mark it read for the admin.
    await markRead(teacherToken, id);
    expect(find(await readInbox(teacherToken), id).read_at).toBeTruthy();
    expect(find(await readInbox(adminToken), id).read_at).toBeNull();

    // The admin reading it later gets their own time, and the teacher's is unchanged.
    const teacherAt = find(await readInbox(teacherToken), id).read_at;
    await markRead(adminToken, id);
    const adminAt = find(await readInbox(adminToken), id).read_at;
    expect(adminAt).toBeTruthy();
    expect(find(await readInbox(teacherToken), id).read_at).toBe(teacherAt);
  });

  it("keeps cursor paging whole: one row per notice, newest first, read state on every page", async () => {
    const a = await publishNotice("Read state: page a");
    const b = await publishNotice("Read state: page b");
    const c = await publishNotice("Read state: page c");
    await markRead(teacherToken, b);

    const single = await readInbox(teacherToken, 50);
    const paged = await readInbox(teacherToken, 2);
    expect(paged.map((x) => x.id)).toEqual(single.map((x) => x.id));
    expect(new Set(paged.map((x) => x.id)).size).toBe(paged.length);

    const order = paged.map((x) => x.id);
    expect(order.indexOf(c)).toBeLessThan(order.indexOf(b));
    expect(order.indexOf(b)).toBeLessThan(order.indexOf(a));
    expect(find(paged, a).read_at).toBeNull();
    expect(find(paged, b).read_at).toBeTruthy();
    expect(find(paged, c).read_at).toBeNull();
  });

  it("refuses the inbox of a school the caller does not belong to", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${ids.tenantB}/communications/announcements/inbox`,
      headers: headers(teacherToken, ids.tenantB),
    });
    expect(res.statusCode).toBe(403);
  });
});
