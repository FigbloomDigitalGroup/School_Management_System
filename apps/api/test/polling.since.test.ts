import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Polling (FIG-1875, B7): the `since` filter on the list reads a phone or a web page polls, through the real figbloom_app login.
 *   chat messages, chat conversations, own notifications, gate visits, the announcement list and the announcement inbox.
 * One parameter name everywhere, inclusive (`>=`), an ISO-8601 time WITH an offset. Negative first (bad values, who is refused,
 * what a non-member or another person's rows do), then what "changed" means for each list, then the cursor binding.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const PASSWORD = "correct-horse-battery";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the since filter on the polled lists (FIG-1875)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const A = () => ids.tenantA;

  const call = (method: "GET" | "POST", who: string | null, path: string, payload?: unknown, tenant: string = ids.tenantA) =>
    ctx.app.inject({
      method,
      url: path.startsWith("/v1/") ? path : `/v1/tenants/${tenant}${path}`,
      headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const get = (who: string | null, path: string, tenant?: string) => call("GET", who, path, undefined, tenant);
  const post = (who: string, path: string, payload?: unknown, tenant?: string) => call("POST", who, path, payload, tenant);
  const enc = (iso: string) => encodeURIComponent(iso);
  const errCode = (res: { json: () => Json }): string => res.json().error.code as string;
  /** The database's own clock, as an ISO string: what the rows' timestamps are written with. */
  const dbNow = async (): Promise<string> => ((await q("SELECT clock_timestamp() AS t")).rows[0]!.t as Date).toISOString();

  async function emailLogin(email: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function idLogin(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function member(name: string, role: string, loginId: string): Promise<string> {
    const userId = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`, [userId, name, ids.adminA]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, A(), role, loginId]);
    return userId;
  }
  async function conversation(who: string, peer: string): Promise<string> {
    const r = await post(who, "/chat/conversations", { peer_user_id: peer });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().conversation.id as string;
  }
  async function say(who: string, conversationId: string, body: string): Promise<string> {
    const r = await post(who, `/chat/conversations/${conversationId}/messages`, { body });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().message.id as string;
  }

  let staffId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    staffId = await member("Staff Poll", "staff", "ST-0001");
    tok.admin = await emailLogin("admin-a@example.com");
    tok.teacherB = await idLogin(ids.tenantB, "TC-0001");
    tok.teacher = await idLogin(A(), "TC-0001");
    tok.parent = await idLogin(A(), "PT-0001");
    tok.staff = await idLogin(A(), "ST-0001");
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ---------------------------------------------------------------------------------------------- the parameter itself
  describe("the value", () => {
    const LISTS = [
      "/chat/conversations",
      "/notifications",
      "/communications/announcements/inbox",
      "/communications/announcements",
      "/gate-visits",
    ];

    it("is refused unless it is an ISO-8601 time with an offset, on every list that takes it", async () => {
      const bad = ["yesterday", "2026-12-05", "2026-12-05T10:00:00", "2026-12-05 10:00:00Z", "1969-12-31T23:59:59Z", "0000-01-01T00:00:00Z", "2026-13-45T10:00:00Z", "1764925800"];
      for (const path of LISTS) {
        for (const value of bad) {
          const res = await get("admin", `${path}?since=${enc(value)}`);
          expect(res.statusCode, `${path} since=${value}: ${res.body}`).toBe(400);
          expect(errCode(res)).toBe("validation_error");
        }
        // repeated: two values are not one time
        const twice = await get("admin", `${path}?since=2026-12-05T10:00:00Z&since=2026-12-05T11:00:00Z`);
        expect(twice.statusCode, path).toBe(400);
      }
      const inConversation = await conversation("admin", ids.teacherA);
      const msgs = await get("admin", `/chat/conversations/${inConversation}/messages?since=yesterday`);
      expect(msgs.statusCode, msgs.body).toBe(400);
      const reach = await get("admin", `/gate-visits?since=${enc("2026-12-05T10:00:00")}`);
      expect(reach.json().error.details?.[0]?.field).toBe("since");
    });

    it("takes Z, a numeric offset, fractions of a second, and an empty value as 'no filter'", async () => {
      for (const v of ["2026-12-05T10:00:00Z", "2026-12-05T10:00Z", "2026-12-05T13:00:00+03:00", "2026-12-05T10:00:00.123456Z", "1970-01-01T00:00:00Z"]) {
        const res = await get("admin", `/notifications?since=${enc(v)}`);
        expect(res.statusCode, `${v}: ${res.body}`).toBe(200);
      }
      expect((await get("admin", "/notifications?since=")).statusCode).toBe(200);
    });

    it("does not change who may read: a caller refused without it is refused with it, and the check comes before the value", async () => {
      // the composer's list needs resource.announcement.read: a teacher gets 403 with a good, a bad and no `since`
      for (const qs of ["", "?since=2026-01-01T00:00:00Z", "?since=nonsense"]) {
        const res = await get("teacher", `/communications/announcements${qs}`);
        expect(res.statusCode, qs).toBe(403);
      }
      expect((await get(null, "/notifications?since=2026-01-01T00:00:00Z")).statusCode).toBe(401);
    });
  });

  // ---------------------------------------------------------------------------------------------- chat
  describe("chat", () => {
    it("messages: only those sent at or after it, newest first; nothing for someone who is not in the chat", async () => {
      const id = await conversation("admin", ids.teacherA);
      const m1 = await say("admin", id, "first");
      const m2 = await say("teacher", id, "second");
      const m3 = await say("admin", id, "third");
      // fixed times so the boundary is exact (messages are append-only; the owner pool is the fixture)
      await q(`UPDATE chat_messages SET created_at = $2 WHERE id = $1`, [m1, "2026-03-01T08:00:00Z"]);
      await q(`UPDATE chat_messages SET created_at = $2 WHERE id = $1`, [m2, "2026-03-02T08:00:00Z"]);
      await q(`UPDATE chat_messages SET created_at = $2 WHERE id = $1`, [m3, "2026-03-03T08:00:00Z"]);
      const ids2 = async (who: string, qs: string) => ((await get(who, `/chat/conversations/${id}/messages${qs}`)).json().messages as Json[]).map((m) => m.id);

      // negative first: a parent (not a member) and a member of another school get the same 404 as without `since`
      for (const who of ["parent", "staff"]) {
        const without = await get(who, `/chat/conversations/${id}/messages`);
        const withSince = await get(who, `/chat/conversations/${id}/messages?since=${enc("2020-01-01T00:00:00Z")}`);
        expect(without.statusCode, who).toBe(404);
        expect(withSince.statusCode, who).toBe(404);
      }
      expect((await get("teacherB", `/chat/conversations/${id}/messages?since=${enc("2020-01-01T00:00:00Z")}`, ids.tenantB)).statusCode).toBe(404);

      expect(await ids2("admin", "")).toEqual([m3, m2, m1]);
      expect(await ids2("admin", `?since=${enc("2026-03-02T08:00:00Z")}`)).toEqual([m3, m2]); // inclusive
      expect(await ids2("teacher", `?since=${enc("2026-03-02T08:00:00.001Z")}`)).toEqual([m3]);
      expect(await ids2("admin", `?since=${enc("2026-03-02T11:00:00+03:00")}`)).toEqual([m3, m2]); // the same instant, other offset
      expect(await ids2("admin", `?since=${enc("2026-03-04T00:00:00Z")}`)).toEqual([]);
    });

    it("conversations: those with a new message, or that the caller read at or after it; never someone else's chat", async () => {
      const quiet = await conversation("admin", staffId);
      const busy = await conversation("admin", ids.teacherA);
      await say("teacher", busy, "ping");
      await q(`UPDATE conversations SET created_at = '2026-01-01T00:00:00Z', last_message_at = NULL WHERE id = $1`, [quiet]);
      await q(`UPDATE conversation_members SET last_read_at = '2026-01-01T00:00:00Z' WHERE conversation_id = $1`, [quiet]);
      await q(`UPDATE conversations SET created_at = '2026-01-01T00:00:00Z', last_message_at = '2026-05-10T12:00:00Z' WHERE id = $1`, [busy]);
      await q(`UPDATE conversation_members SET last_read_at = '2026-01-01T00:00:00Z' WHERE conversation_id = $1`, [busy]);
      const list = async (who: string, qs: string) => ((await get(who, `/chat/conversations${qs}`)).json().conversations as Json[]).map((c) => c.id);

      // negative first: the staff member is only in the quiet chat, the parent in none, so `since` never gives them the busy one
      expect(await list("staff", `?since=${enc("2000-01-01T00:00:00Z")}`)).toEqual([quiet]);
      expect(await list("staff", `?since=${enc("2026-05-01T00:00:00Z")}`)).toEqual([]);
      expect(await list("parent", `?since=${enc("2000-01-01T00:00:00Z")}`)).toEqual([]);

      const mid = enc("2026-05-01T00:00:00Z");
      expect(await list("admin", `?since=${mid}`)).toEqual([busy]);
      expect(await list("teacher", `?since=${mid}`)).toEqual([busy]);
      const all = await list("admin", `?since=${enc("2025-01-01T00:00:00Z")}`);
      expect(all).toEqual(expect.arrayContaining([busy, quiet]));
      // the caller's own read counts (it moves unread_count, e.g. read on another device) and is the caller's only
      const t0 = await dbNow();
      await sleep(20);
      expect((await post("teacher", `/chat/conversations/${busy}/read`)).statusCode).toBe(204);
      expect(await list("teacher", `?since=${enc(t0)}`)).toEqual([busy]);
      expect(await list("admin", `?since=${enc(t0)}`)).toEqual([]); // the admin's own state did not change
      // a conversation that changed keeps its full record (unread count, last message)
      const item = ((await get("admin", `/chat/conversations?since=${mid}`)).json().conversations as Json[])[0]!;
      expect(item.unread_count).toBe(2); // the teacher's message above and the one from the messages test: the pair shares one chat
      expect(item.last_message.body).toBe("ping");
    });
  });

  // ---------------------------------------------------------------------------------------------- notifications
  describe("notifications", () => {
    it("own notifications that arrived, or were read, at or after it; never another person's", async () => {
      const mk = async (user: string, title: string, created: string, readAt: string | null) =>
        (
          await q(
            `INSERT INTO notifications (tenant_id, recipient_user_id, category, event_type, title, body, source_event_key, created_at, read_at)
             VALUES ($1, $2, 'general', 'poll.test', $3, 'body', $4, $5, $6) RETURNING id`,
            [A(), user, title, randomUUID(), created, readAt],
          )
        ).rows[0]!.id as string;
      const old = await mk(ids.adminA, "old", "2026-01-01T00:00:00Z", null);
      const readLate = await mk(ids.adminA, "read late", "2026-01-02T00:00:00Z", "2026-12-02T00:00:00Z");
      const fresh = await mk(ids.adminA, "fresh", "2026-12-01T00:00:00Z", null);
      const others = await mk(ids.teacherA, "teacher's", "2026-12-03T00:00:00Z", null);
      const list = async (who: string, qs: string) => ((await get(who, `/notifications${qs}`)).json().notifications as Json[]).map((n) => n.id);
      const since = enc("2026-12-01T00:00:00Z");

      // negative first: nobody gets another person's row, with or without `since`
      expect(await list("admin", `?since=${since}`)).not.toContain(others);
      expect(await list("teacher", `?since=${since}`)).toEqual([others]);
      expect(await list("parent", `?since=${enc("2000-01-01T00:00:00Z")}`)).toEqual([]);

      expect(await list("admin", `?since=${since}`)).toEqual([fresh, readLate]); // newest created_at first
      expect(await list("admin", `?since=${since}&unread_only=true`)).toEqual([fresh]); // composes with the other filters
      expect(await list("admin", `?since=${enc("2026-12-02T00:00:00Z")}`)).toEqual([readLate]); // inclusive, on read_at
      expect(await list("admin", `?since=${enc("2026-12-02T00:00:00.001Z")}`)).toEqual([]);

      // marking one read puts it back in the next poll
      const t0 = await dbNow();
      await sleep(20);
      expect((await post("admin", `/notifications/${old}/read`)).statusCode).toBe(200);
      expect(await list("admin", `?since=${enc(t0)}`)).toEqual([old]);
    });
  });

  // ---------------------------------------------------------------------------------------------- gate visits
  describe("gate visits", () => {
    it("visits touched at or after it (every step counts); a host who may not read the log still sees only their own", async () => {
      const visit = async (name: string, hostUser?: string) => {
        const r = await post("admin", "/gate-visits", {
          visitor_name: name,
          purpose: "poll test",
          host_kind: hostUser ? "teacher" : "office",
          ...(hostUser ? { host_user_id: hostUser } : {}),
        });
        expect(r.statusCode, r.body).toBe(201);
        return r.json().visit.id as string;
      };
      const names = async (who: string, qs: string) => ((await get(who, `/gate-visits${qs}`)).json().visits as Json[]).map((v) => v.visitor_name).sort();

      const old = await visit("Old Visitor");
      const hosted = await visit("Hosted Visitor", ids.teacherA);
      await sleep(30);
      const t1 = await dbNow();
      await sleep(30);
      const fresh = await visit("Fresh Visitor");
      const freshHosted = await visit("Fresh Hosted", ids.teacherA);

      // negative first: the teacher is no desk, so they get only what they host, and a parent hosts nothing
      expect(await names("teacher", `?since=${enc("2000-01-01T00:00:00Z")}`)).toEqual(["Fresh Hosted", "Hosted Visitor"]);
      expect(await names("teacher", `?since=${enc(t1)}`)).toEqual(["Fresh Hosted"]);
      expect(await names("parent", `?since=${enc("2000-01-01T00:00:00Z")}`)).toEqual([]);
      const row = ((await get("teacher", `/gate-visits?since=${enc(t1)}`)).json().visits as Json[])[0]!;
      expect(row.visitor_phone ?? null).toBeNull(); // the host's view keeps its reduced record (S12-03)

      expect(await names("admin", `?since=${enc(t1)}`)).toEqual(["Fresh Hosted", "Fresh Visitor"]);
      // moving an older visit along is a change: it comes back, with the new status
      expect((await post("admin", `/gate-visits/${old}/advance`, { status: "at_reception" })).statusCode).toBe(200);
      const after = (await get("admin", `/gate-visits?since=${enc(t1)}`)).json().visits as Json[];
      expect(after.map((v) => v.visitor_name).sort()).toEqual(["Fresh Hosted", "Fresh Visitor", "Old Visitor"]);
      expect(after.find((v) => v.id === old)!.status).toBe("at_reception");
      // and an escalation touches the visit too
      await sleep(30);
      const t2 = await dbNow();
      await sleep(30);
      expect((await post("admin", `/gate-visits/${fresh}/escalate`, {})).statusCode).toBe(200);
      expect(await names("admin", `?since=${enc(t2)}&open=true`)).toEqual(["Fresh Visitor"]);
      expect(hosted).not.toBe(freshHosted);
    });

    it("the cursor is bound to `since`: the next page needs the same value", async () => {
      const t0 = await dbNow();
      await sleep(30);
      for (const n of ["P1", "P2", "P3"]) {
        expect((await post("admin", "/gate-visits", { visitor_name: n, purpose: "page", host_kind: "office" })).statusCode).toBe(201);
      }
      const first = await get("admin", `/gate-visits?since=${enc(t0)}&limit=2`);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().visits).toHaveLength(2);
      const cursor = first.json().page.next_cursor as string;
      expect(cursor).toBeTruthy();
      const second = await get("admin", `/gate-visits?since=${enc(t0)}&limit=2&cursor=${cursor}`);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().visits).toHaveLength(1);
      // a cursor from a poll under one `since` is refused under another, and without any
      const other = await get("admin", `/gate-visits?since=${enc("2000-01-01T00:00:00Z")}&limit=2&cursor=${cursor}`);
      expect(other.statusCode).toBe(400);
      expect(errCode(other)).toBe("validation_error");
      expect((await get("admin", `/gate-visits?limit=2&cursor=${cursor}`)).statusCode).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------------------------- announcements
  describe("announcements", () => {
    async function announce(subject: string, publish = true): Promise<string> {
      const c = await post("admin", "/communications/announcements", { subject, body: "body of " + subject });
      expect(c.statusCode, c.body).toBe(201);
      const id = c.json().announcement.id as string;
      if (publish) expect((await post("admin", `/communications/announcements/${id}/publish`)).statusCode).toBe(200);
      return id;
    }

    it("the inbox: notices published, or marked read by the caller, at or after it; the composer's list: written or published", async () => {
      const a1 = await announce("Poll one");
      await sleep(30);
      const t1 = await dbNow();
      await sleep(30);
      const a2 = await announce("Poll two");
      const draft = await announce("Poll draft", false);
      const inbox = async (who: string, qs: string) => ((await get(who, `/communications/announcements/inbox${qs}`)).json().announcements as Json[]).map((a) => a.subject);
      const composer = async (qs: string) => ((await get("admin", `/communications/announcements${qs}`)).json().announcements as Json[]).map((a) => a.subject);

      // negative first: a draft is in nobody's inbox, `since` or not, and the composer's list stays refused for a teacher
      expect(await inbox("teacher", `?since=${enc("2000-01-01T00:00:00Z")}`)).not.toContain("Poll draft");
      expect(await inbox("teacher", `?since=${enc(t1)}`)).toEqual(["Poll two"]);
      expect((await get("teacher", `/communications/announcements?since=${enc(t1)}`)).statusCode).toBe(403);

      // the composer's list: a draft counts by when it was written, a published one by when it was written or published
      expect((await composer(`?since=${enc(t1)}`)).sort()).toEqual(["Poll draft", "Poll two"]);
      expect(await composer(`?since=${enc(t1)}&published=true`)).toEqual(["Poll two"]);
      // publishing the draft later is a change of its own
      await sleep(30);
      const t2 = await dbNow();
      await sleep(30);
      expect((await post("admin", `/communications/announcements/${draft}/publish`)).statusCode).toBe(200);
      expect(await composer(`?since=${enc(t2)}`)).toEqual(["Poll draft"]);
      expect(await inbox("teacher", `?since=${enc(t2)}`)).toEqual(["Poll draft"]);

      // the caller's own read brings an older notice back, with its read_at; another person's read does not
      await sleep(30);
      const t3 = await dbNow();
      await sleep(30);
      expect((await post("teacher", `/communications/announcements/${a1}/read`)).statusCode).toBe(204);
      const mine = (await get("teacher", `/communications/announcements/inbox?since=${enc(t3)}`)).json().announcements as Json[];
      expect(mine.map((a) => a.id)).toEqual([a1]);
      expect(mine[0]!.read_at).toBeTruthy();
      expect(await inbox("admin", `?since=${enc(t3)}`)).toEqual([]);
      expect(a2).toBeTruthy();
    });
  });
});
