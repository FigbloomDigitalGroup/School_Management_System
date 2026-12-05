import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { chatCapabilities, isNotOnApiError, noticesCapabilities } from "../capabilities";
import {
  chatFileUrl, fetchChatContacts, fetchChatMessages, fetchChatUnreadCount, fetchConversationPeople, fetchMyConversations, fetchSchoolConversations,
  markConversationRead, pushChatMessage, removeUnsentChatFile, sendChatMessage, startConversation, subscribeChatMessages, uploadChatBlob,
} from "../chat";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { THREAD_MESSAGES, UNKNOWN_PERSON, messageFromApi, POLL_MESSAGES } from "./chatApi";
import { DIRECTORY_TTL_MS, resetDirectory } from "./directoryApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const ANN = "aaaaaaaa-0000-4000-8000-000000000002";
const BOB = "aaaaaaaa-0000-4000-8000-000000000003";
const STRANGER = "aaaaaaaa-0000-4000-8000-000000000004";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const P = `/v1/tenants/${T}`;

const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const refused = (code: string, status: number, message = "no"): FakeReply => ({ status, body: { error: { code, message } } });
const stamp = { created_at: "2026-11-20T08:00:00Z", updated_at: "2026-11-20T08:00:00Z" };
const staff = (o: Record<string, unknown> = {}) => ({
  id: "s1", tenantId: T, full_name: "Ann Mwangi", staff_title: "Deputy Principal", classification: "teacher", phone: null, email: null,
  userId: ANN, active: true, archived_at: null, ...stamp, ...o,
});
const conv = (id: string, peer: string, last: string | null = "2026-11-24T10:00:00Z", extra: Record<string, unknown> = {}) => ({
  id, tenant_id: T, pair_key: `${ME}:${peer}`, created_by: ME, created_at: "2026-11-20T08:00:00Z", last_message_at: last, peer_user_id: peer, ...extra,
});
/** The `last_message` of a list item (W1.10e). */
const lastMsg = (id: string, sender: string, body: string, at = "2026-11-24T10:00:00Z") => ({ id, sender_id: sender, body, created_at: at });
const msg = (id: string, conversation: string, sender: string, body: string, at = "2026-11-24T10:00:00Z") => ({
  id, tenant_id: T, conversation_id: conversation, sender_id: sender, body, created_at: at,
});

let api: FakeApi;

// A person who may read the school's staff and more (a school admin) unless a test says otherwise.
const ALL_PERMS: FakeRoute = { body: { items: ["resource.staff.read", "resource.learner.read", "resource.attendance.read", "resource.academics.read", "resource.transport.read"], page: page() } };

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi({ "GET /v1/rbac/permissions": ALL_PERMS, ...routes });
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  resetDirectory();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: ME }));
  setApiActiveTenant(T);
  return api;
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetApiClient();
  resetDirectory();
  initBackend({ kind: "supabase" });
});

describe("capabilities", () => {
  it("hide files, calls and oversight on the API, show chat unread counts and notice read state there, and keep every one on Supabase", () => {
    initBackend({ kind: "supabase" });
    expect(chatCapabilities()).toEqual({ attachments: true, calls: true, oversight: true, unreadCounts: true });
    expect(noticesCapabilities()).toEqual({ readState: true });
    initBackend({ kind: "api", apiUrl: BASE });
    expect(chatCapabilities()).toEqual({ attachments: false, calls: false, oversight: false, unreadCounts: true });
    expect(noticesCapabilities()).toEqual({ readState: true });
  });
});

describe("messageFromApi", () => {
  it("is a text message with no file", () => {
    expect(messageFromApi(msg("m1", C1, ANN, "hello"))).toEqual({
      id: "m1", conversationId: C1, senderId: ANN, body: "hello", filePath: null, fileName: null, mimeType: null, sizeBytes: null, createdAt: "2026-11-24T10:00:00Z",
    });
  });
});

describe("fetchMyConversations on the API", () => {
  it("names the other person from the staff list, and shows the list's last message as the preview, with no request per chat", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: {
        body: {
          conversations: [
            conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: 2, last_message: lastMsg("m2", ANN, "See you Friday\nbring the forms") }),
            conv(C2, BOB, null, { unread_count: 0, last_message: null }),
          ],
          page: page(),
        },
      },
      [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } },
    });
    const list = await fetchMyConversations();
    expect(list).toEqual([
      {
        id: C1, otherId: ANN, otherName: "Ann Mwangi", otherRole: "teacher", otherAvatarUrl: null, lastMessageAt: "2026-11-24T10:00:00Z",
        lastBody: "See you Friday\nbring the forms", lastSenderId: ANN, unread: 2, canReply: true, nameKnown: true,
      },
      {
        id: C2, otherId: BOB, otherName: UNKNOWN_PERSON, otherRole: "staff", otherAvatarUrl: null, lastMessageAt: null,
        lastBody: null, lastSenderId: null, unread: 0, canReply: true, nameKnown: false,
      },
    ]);
    // The preview and the count came with the list: no message was read for either chat.
    expect(api.calls.filter((c) => c.path.endsWith("/messages"))).toHaveLength(0);
  });

  it("counts a chat whose list item has no unread_count or last_message as read, with no preview", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN)], page: page() } },
      [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } },
    });
    expect((await fetchMyConversations())[0]).toMatchObject({ unread: 0, lastBody: null, lastSenderId: null });
  });

  it("shows 'Someone at the school' only for a chat the list gives no name for (an older API), when the person may not read the staff list", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: 1, last_message: lastMsg("m1", ME, "hi") })], page: page() } },
      [`GET ${P}/staff`]: refused("forbidden", 403),
    });
    const [c] = await fetchMyConversations();
    expect(c).toMatchObject({ otherName: UNKNOWN_PERSON, nameKnown: false, lastBody: "hi", lastSenderId: ME, unread: 1 });
  });

  it("names a chat from the list's own peer_full_name and peer_role for a plain teacher, a parent's included, with no staff-list read", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": { body: { items: ["resource.teaching.read", "tenant.read"], page: page() } },
      [`GET ${P}/chat/conversations`]: {
        body: {
          conversations: [
            conv(C1, ANN, "2026-11-24T10:00:00Z", { peer_full_name: "Ann Mwangi", peer_role: "teacher", unread_count: 2, last_message: lastMsg("m1", ANN, "Staff meeting at 4") }),
            conv(C2, BOB, "2026-11-23T10:00:00Z", { peer_full_name: "Beatrice Otieno", peer_role: "parent", unread_count: 0, last_message: lastMsg("m2", BOB, "Is Wanjiru ready?") }),
          ],
          page: page(),
        },
      },
    });
    const [teacher, parent] = await fetchMyConversations("teacher");
    expect(teacher).toMatchObject({ otherId: ANN, otherName: "Ann Mwangi", otherRole: "teacher", nameKnown: true, unread: 2 });
    expect(parent).toMatchObject({ otherId: BOB, otherName: "Beatrice Otieno", otherRole: "parent", nameKnown: true });
    expect(server.callsTo(`GET ${P}/staff`)).toHaveLength(0);
    expect(server.callsTo(`GET ${P}/chat/contacts`)).toHaveLength(0);
  });

  it("keeps the staff list's record first when the person may read it, and names a peer it does not list (a parent) from the conversation", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: {
        body: {
          conversations: [
            conv(C1, ANN, "2026-11-24T10:00:00Z", { peer_full_name: "Ann (account name)", peer_role: "staff" }),
            conv(C2, BOB, "2026-11-23T10:00:00Z", { peer_full_name: "Beatrice Otieno", peer_role: "parent" }),
          ],
          page: page(),
        },
      },
      [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } },
    });
    const [fromStaff, fromList] = await fetchMyConversations("school_admin");
    expect(fromStaff).toMatchObject({ otherName: "Ann Mwangi", otherRole: "teacher", nameKnown: true });
    expect(fromList).toMatchObject({ otherName: "Beatrice Otieno", otherRole: "parent", nameKnown: true });
  });

  it("keeps the name of a peer who has left the school (no peer_role) and falls back to the staff role word", async () => {
    boot({
      "GET /v1/rbac/permissions": { body: { items: ["resource.teaching.read"], page: page() } },
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { peer_full_name: "Ann Mwangi", peer_role: null })], page: page() } },
    });
    const [c] = await fetchMyConversations("teacher");
    expect(c).toMatchObject({ otherName: "Ann Mwangi", otherRole: "staff", nameKnown: true });
  });

  it("does not even ask for the staff list when the permission list says the person may not read it (no refused read)", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": { body: { items: ["resource.teaching.read", "tenant.read"], page: page() } },
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: 0, last_message: lastMsg("m1", ME, "hi") })], page: page() } },
    });
    const [c] = await fetchMyConversations();
    expect(c).toMatchObject({ otherName: UNKNOWN_PERSON, nameKnown: false, lastBody: "hi" });
    expect(server.callsTo(`GET ${P}/staff`)).toHaveLength(0);
  });

  it("does not hide a real failure of the staff list as 'not allowed'", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN)], page: page() } },
      [`GET ${P}/staff`]: refused("internal", 500),
    });
    await expect(fetchMyConversations()).rejects.toMatchObject({ status: 500 });
  });

  it("follows the list's pages", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: (call) => (call.query.get("cursor") === "p2"
        ? { body: { conversations: [conv(C2, BOB, null)], page: page() } }
        : { body: { conversations: [conv(C1, ANN, null)], page: page("p2") } }),
      [`GET ${P}/staff`]: { body: { staff: [], page: page() } },
    });
    expect((await fetchMyConversations()).map((c) => c.id)).toEqual([C1, C2]);
  });

  it("keeps each chat's own count and preview across the list's pages", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: (call) => (call.query.get("cursor") === "p2"
        ? { body: { conversations: [conv(C2, BOB, "2026-11-23T10:00:00Z", { unread_count: 5, last_message: lastMsg("m9", BOB, "second page") })], page: page() } }
        : { body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: 3, last_message: lastMsg("m8", ANN, "first page") })], page: page("p2") } }),
      [`GET ${P}/staff`]: { body: { staff: [], page: page() } },
    });
    const list = await fetchMyConversations();
    expect(list.map((c) => [c.id, c.unread, c.lastBody])).toEqual([[C1, 3, "first page"], [C2, 5, "second page"]]);
  });

  it("keeps the staff list for a minute, so a polled list does not ask for it each time", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, null)], page: page() } },
      [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } },
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T10:00:00Z"));
    await fetchMyConversations();
    await fetchMyConversations();
    expect(api.callsTo(`GET ${P}/staff`)).toHaveLength(1);
    vi.setSystemTime(new Date(Date.now() + DIRECTORY_TTL_MS + 1));
    await fetchMyConversations();
    expect(api.callsTo(`GET ${P}/staff`)).toHaveLength(2);
  });

  it("does not use one school's staff list for another school", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, null)], page: page() } },
      [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } },
      [`GET /v1/tenants/${T2}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, null)], page: page() } },
      [`GET /v1/tenants/${T2}/staff`]: { body: { staff: [staff({ full_name: "Other School Ann" })], page: page() } },
    });
    expect((await fetchMyConversations())[0]!.otherName).toBe("Ann Mwangi");
    setApiActiveTenant(T2);
    expect((await fetchMyConversations())[0]!.otherName).toBe("Other School Ann");
    setApiActiveTenant(T);
    expect((await fetchMyConversations())[0]!.otherName).toBe("Ann Mwangi");
    expect(api.callsTo(`GET ${P}/staff`)).toHaveLength(2);
  });

  it("keeps a refusal to read the staff list for a minute too", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [], page: page() } },
      [`GET ${P}/staff`]: refused("forbidden", 403),
    });
    await fetchMyConversations();
    await fetchMyConversations();
    expect(api.callsTo(`GET ${P}/staff`)).toHaveLength(1);
  });
});

describe("fetchChatContacts on the API", () => {
  it("offers active staff who have an account, not the signed-in person, by name", async () => {
    boot({
      [`GET ${P}/staff`]: {
        body: {
          staff: [
            staff({ id: "s2", full_name: "Zed Otieno", userId: BOB, staff_title: null, classification: "driver" }),
            staff(),
            staff({ id: "s3", full_name: "No Account", userId: null }),
            staff({ id: "s4", full_name: "Left The School", userId: STRANGER, active: false }),
            staff({ id: "s5", full_name: "Me Myself", userId: ME }),
          ],
          page: page(),
        },
      },
    });
    expect(await fetchChatContacts()).toEqual([
      { profileId: ANN, name: "Ann Mwangi", role: "teacher", avatarUrl: null, detail: "Deputy Principal" },
      { profileId: BOB, name: "Zed Otieno", role: "driver", avatarUrl: null, detail: "Driver" },
    ]);
  });

  it("a plain teacher, who may not read the staff list, picks from GET /chat/contacts: every page, by name, not themselves, with no staff-list read", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": { body: { items: ["resource.teaching.read", "tenant.read"], page: page() } },
      [`GET ${P}/chat/contacts`]: (call) =>
        call.query.get("cursor") === "next"
          ? { body: { contacts: [{ user_id: ME, full_name: "Me Myself", role: "teacher" }, { user_id: ANN, full_name: "Ann Mwangi", role: "teacher" }], page: page() } }
          : { body: { contacts: [{ user_id: BOB, full_name: "Zed Otieno", role: "driver" }, { user_id: STRANGER, full_name: "Principal", role: "school_admin" }], page: page("next") } },
    });
    expect(await fetchChatContacts("teacher")).toEqual([
      { profileId: ANN, name: "Ann Mwangi", role: "teacher", avatarUrl: null, detail: "Teacher" },
      { profileId: STRANGER, name: "Principal", role: "school_admin", avatarUrl: null, detail: "School office" },
      { profileId: BOB, name: "Zed Otieno", role: "driver", avatarUrl: null, detail: "Driver" },
    ]);
    expect(server.callsTo(`GET ${P}/chat/contacts`)).toHaveLength(2);
    expect(server.callsTo(`GET ${P}/staff`)).toHaveLength(0);
  });

  const PARENTS = `GET ${P}/me/teaching/chat-parents`;
  const parentRow = (id: string, name: string, reason: string) => ({ user_id: id, full_name: name, role: "parent", reason });
  const TEACHER_PERMS: FakeRoute = { body: { items: ["resource.teaching.read", "tenant.read"], page: page() } };
  const colleagues: FakeRoute = { body: { contacts: [{ user_id: BOB, full_name: "Zed Otieno", role: "teacher" }, { user_id: ANN, full_name: "Ann Mwangi", role: "teacher" }], page: page() } };

  it("a plain teacher also picks the parents of their learners, after the colleagues, by name, with the reason as the subtitle, every page", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": TEACHER_PERMS,
      [`GET ${P}/chat/contacts`]: colleagues,
      [PARENTS]: (call) =>
        call.query.get("cursor") === "next"
          ? { body: { parents: [parentRow(C1, "Grace Ochieng", "Parent of Amina Ochieng (Form 1 East)")], page: page() } }
          : { body: { parents: [parentRow(C2, "Peter Mwangi", "Parent of Brian Mwangi (Form 1 East), Cara Mwangi (Form 2 West)")], page: page("next") } },
    });
    expect(await fetchChatContacts("teacher")).toEqual([
      { profileId: ANN, name: "Ann Mwangi", role: "teacher", avatarUrl: null, detail: "Teacher" },
      { profileId: BOB, name: "Zed Otieno", role: "teacher", avatarUrl: null, detail: "Teacher" },
      { profileId: C1, name: "Grace Ochieng", role: "parent", avatarUrl: null, detail: "Parent of Amina Ochieng (Form 1 East)" },
      { profileId: C2, name: "Peter Mwangi", role: "parent", avatarUrl: null, detail: "Parent of Brian Mwangi (Form 1 East), Cara Mwangi (Form 2 West)" },
    ]);
    expect(server.callsTo(PARENTS)).toHaveLength(2);
    expect(server.callsTo(`GET ${P}/staff`)).toHaveLength(0);
  });

  it("a teacher who teaches nothing gets the colleagues only (an empty list, not an error)", async () => {
    boot({ "GET /v1/rbac/permissions": TEACHER_PERMS, [`GET ${P}/chat/contacts`]: colleagues, [PARENTS]: { body: { parents: [], page: page() } } });
    expect((await fetchChatContacts("teacher")).map((c) => c.profileId)).toEqual([ANN, BOB]);
  });

  it("never asks for parents when the permission list lacks resource.teaching.read (a driver), or for office staff, a parent, a learner or an administrator", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": { body: { items: ["tenant.read"], page: page() } },
      [`GET ${P}/chat/contacts`]: colleagues,
      [PARENTS]: refused("forbidden", 403),
    });
    expect((await fetchChatContacts("driver")).map((c) => c.profileId)).toEqual([ANN, BOB]);
    expect(server.callsTo(PARENTS)).toHaveLength(0);
    // Whatever the role says (or when it is not passed, as on the phone), the permission list decides: no resource.teaching.read, no read.
    expect((await fetchChatContacts("teacher")).map((c) => c.profileId)).toEqual([ANN, BOB]);
    expect((await fetchChatContacts()).map((c) => c.profileId)).toEqual([ANN, BOB]);
    expect(server.callsTo(PARENTS)).toHaveLength(0);

    // The office holds resource.teaching.read, but the server gives them no parents (may_talk), so the read is not made either.
    const office = boot({ "GET /v1/rbac/permissions": TEACHER_PERMS, [`GET ${P}/chat/contacts`]: colleagues, [PARENTS]: refused("forbidden", 403) });
    expect((await fetchChatContacts("staff")).map((c) => c.profileId)).toEqual([ANN, BOB]);
    expect(office.callsTo(PARENTS)).toHaveLength(0);

    // A school administrator keeps the staff list; a parent and a learner keep /me/chat-contacts: none of them reads the teacher's parents.
    const admin = boot({ [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } }, [PARENTS]: refused("forbidden", 403) });
    expect((await fetchChatContacts("school_admin")).map((c) => c.profileId)).toEqual([ANN]);
    expect(admin.callsTo(PARENTS)).toHaveLength(0);
    for (const role of ["parent", "student"] as const) {
      const family = boot({ [`GET ${P}/me/chat-contacts`]: { body: { contacts: [{ user_id: ANN, full_name: "Ann Mwangi", role: "teacher", teaches: [] }] } }, [PARENTS]: refused("forbidden", 403) });
      expect((await fetchChatContacts(role)).map((c) => c.profileId)).toEqual([ANN]);
      expect(family.callsTo(PARENTS)).toHaveLength(0);
    }
  });

  it("keeps the colleagues when the API has no such route yet (404), and shows any other failure as the server's own", async () => {
    boot({ "GET /v1/rbac/permissions": TEACHER_PERMS, [`GET ${P}/chat/contacts`]: colleagues, [PARENTS]: refused("not_found", 404) });
    expect((await fetchChatContacts("teacher")).map((c) => c.profileId)).toEqual([ANN, BOB]);

    boot({ "GET /v1/rbac/permissions": TEACHER_PERMS, [`GET ${P}/chat/contacts`]: colleagues, [PARENTS]: refused("forbidden", 403, "Not a member") });
    const err = await fetchChatContacts("teacher").catch((e: unknown) => e);
    expect(isNotOnApiError(err)).toBe(false);
    expect(err).toMatchObject({ status: 403 });
  });

  it("a person who may read the staff list keeps the staff list as the picker and never reads /chat/contacts", async () => {
    const server = boot({ [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } } });
    expect((await fetchChatContacts("school_admin")).map((c) => c.profileId)).toEqual([ANN]);
    expect(server.callsTo(`GET ${P}/chat/contacts`)).toHaveLength(0);
  });

  it("a refusal or failure of /chat/contacts is the server's own error, not 'not on the new system yet'", async () => {
    boot({
      "GET /v1/rbac/permissions": { body: { items: ["resource.teaching.read"], page: page() } },
      [`GET ${P}/chat/contacts`]: refused("forbidden", 403, "Not a member"),
    });
    const err = await fetchChatContacts("teacher").catch((e: unknown) => e);
    expect(isNotOnApiError(err)).toBe(false);
    expect(err).toMatchObject({ status: 403 });
  });
});

describe("startConversation, people and messages on the API", () => {
  it("opens a chat with the person and answers the conversation id", async () => {
    boot({ [`POST ${P}/chat/conversations`]: { status: 201, body: { conversation: conv(C1, ANN) } } });
    expect(await startConversation(ANN)).toBe(C1);
    expect(api.calls[0]!.body).toEqual({ peer_user_id: ANN });
    expect(api.calls[0]!.headers["x-tenant-id"]).toBe(T);
  });

  it("a refused pair is the server's own 403", async () => {
    boot({ [`POST ${P}/chat/conversations`]: refused("forbidden", 403, "These users may not chat") });
    await expect(startConversation(BOB)).rejects.toMatchObject({ status: 403, message: "These users may not chat" });
  });

  it("fetchConversationPeople answers the other person, named when the staff list can be read", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN), conv(C2, BOB)], page: page() } },
      [`GET ${P}/staff`]: { body: { staff: [staff()], page: page() } },
    });
    expect(await fetchConversationPeople(C1)).toEqual([{ profileId: ANN, name: "Ann Mwangi", role: "teacher", avatarUrl: null }]);
    expect(await fetchConversationPeople(C2)).toEqual([{ profileId: BOB, name: UNKNOWN_PERSON, role: "staff", avatarUrl: null }]);
    expect(await fetchConversationPeople("c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3")).toEqual([]);
  });

  it("fetchConversationPeople names the other person from the conversation for a plain teacher", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": { body: { items: ["resource.teaching.read"], page: page() } },
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, BOB, "2026-11-24T10:00:00Z", { peer_full_name: "Beatrice Otieno", peer_role: "parent" })], page: page() } },
    });
    expect(await fetchConversationPeople(C1, "teacher")).toEqual([{ profileId: BOB, name: "Beatrice Otieno", role: "parent", avatarUrl: null }]);
    expect(server.callsTo(`GET ${P}/staff`)).toHaveLength(0);
  });

  it("fetchChatMessages answers the thread oldest first, across pages", async () => {
    boot({
      [`GET ${P}/chat/conversations/${C1}/messages`]: (call) => (call.query.get("cursor") === "p2"
        ? { body: { messages: [msg("m1", C1, ANN, "first", "2026-11-24T09:00:00Z")], page: page() } }
        : { body: { messages: [msg("m3", C1, ME, "third", "2026-11-24T11:00:00Z"), msg("m2", C1, ANN, "second", "2026-11-24T10:00:00Z")], page: page("p2") } }),
    });
    const thread = await fetchChatMessages(C1);
    expect(thread.map((m) => m.body)).toEqual(["first", "second", "third"]);
    expect(api.calls[0]!.query.get("limit")).toBe("200");
  });

  it("stops at the newest 1,000 messages of a long thread", async () => {
    const n = 1_300;
    boot({
      [`GET ${P}/chat/conversations/${C1}/messages`]: (call) => {
        const cursor = Number(call.query.get("cursor") ?? 0);
        const items = Array.from({ length: 200 }, (_, i) => msg(`m${n - cursor - i}`, C1, ANN, `#${n - cursor - i}`));
        return { body: { messages: items, page: page(cursor + 200 < n ? String(cursor + 200) : null) } };
      },
    });
    const thread = await fetchChatMessages(C1);
    expect(THREAD_MESSAGES).toBe(1_000);
    expect(thread).toHaveLength(1_000);
    expect(thread[0]!.body).toBe("#301");
    expect(thread[999]!.body).toBe("#1300");
    expect(api.calls).toHaveLength(5);
  });

  it("sendChatMessage posts the trimmed text and answers the message", async () => {
    boot({ [`POST ${P}/chat/conversations/${C1}/messages`]: { status: 201, body: { message: msg("m9", C1, ME, "ok then") } } });
    const sent = await sendChatMessage(C1, "  ok then \n", undefined);
    expect(sent).toMatchObject({ id: "m9", body: "ok then", senderId: ME, filePath: null });
    expect(api.calls[0]!.body).toEqual({ body: "ok then" });
  });

  it("sendChatMessage refuses a file, and an empty message, without calling the server", async () => {
    boot({});
    const file = { path: "x", name: "x.pdf", mimeType: "application/pdf", sizeBytes: 3 };
    const err = await sendChatMessage(C1, "see attached", file).catch((e: unknown) => e);
    expect(isNotOnApiError(err)).toBe(true);
    await expect(sendChatMessage(C1, "   ", undefined)).rejects.toThrow("Write a message first.");
    await expect(sendChatMessage(C1, null, undefined)).rejects.toThrow("Write a message first.");
    expect(api.calls).toHaveLength(0);
  });

  it("markConversationRead posts to the read endpoint", async () => {
    boot({ [`POST ${P}/chat/conversations/${C1}/read`]: { status: 204 } });
    await markConversationRead(C1);
    expect(api.callsTo(`POST ${P}/chat/conversations/${C1}/read`)).toHaveLength(1);
  });
});

describe("fetchChatUnreadCount on the API (the sidebar badge)", () => {
  it("is the sum of every chat's unread_count, over all the list's pages", async () => {
    boot({
      [`GET ${P}/chat/conversations`]: (call) => (call.query.get("cursor") === "p2"
        ? { body: { conversations: [conv(C2, BOB, "2026-11-23T10:00:00Z", { unread_count: 4 })], page: page() } }
        : { body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: 3 })], page: page("p2") } }),
    });
    expect(await fetchChatUnreadCount()).toBe(7);
    expect(api.callsTo(`GET ${P}/chat/conversations`)).toHaveLength(2);
    // It reads no thread and no staff list: the counts are on the list.
    expect(api.calls.filter((c) => c.path.endsWith("/messages") || c.path.endsWith("/staff"))).toHaveLength(0);
  });

  it("is 0 with no chats, and for chats that report no count", async () => {
    boot({ [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN)], page: page() } } });
    expect(await fetchChatUnreadCount()).toBe(0);
    boot({ [`GET ${P}/chat/conversations`]: { body: { conversations: [], page: page() } } });
    expect(await fetchChatUnreadCount()).toBe(0);
  });

  it("drops once a chat is marked read, as the server answers 0 for it", async () => {
    let c1 = 3;
    boot({
      [`GET ${P}/chat/conversations`]: () => ({ body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: c1 }), conv(C2, BOB, "2026-11-23T10:00:00Z", { unread_count: 2 })], page: page() } }),
      [`POST ${P}/chat/conversations/${C1}/read`]: () => { c1 = 0; return { status: 204 }; },
    });
    expect(await fetchChatUnreadCount()).toBe(5);
    await markConversationRead(C1);
    expect(await fetchChatUnreadCount()).toBe(2);
  });
});

describe("what the API cannot do, in chat.ts", () => {
  it("has no push to ask for, and nothing to remove", async () => {
    boot({});
    await pushChatMessage("m1");
    await removeUnsentChatFile("a/b.pdf");
    expect(api.calls).toHaveLength(0);
  });

  it("says files and the office's view of every chat are not on the new system yet", async () => {
    boot({});
    const blob = new Blob(["x"]);
    for (const attempt of [
      () => uploadChatBlob(T, C1, { blob, name: "x.pdf", mimeType: "application/pdf" }),
      () => chatFileUrl("a/b.pdf"),
      () => fetchSchoolConversations(T),
    ]) {
      const err = await attempt().catch((e: unknown) => e);
      expect(isNotOnApiError(err)).toBe(true);
    }
    expect(api.calls).toHaveLength(0);
  });
});

describe("subscribeChatMessages on the API polls", () => {
  it("an open thread asks for the newest 50 every few seconds and reports each message once, the first answer included", async () => {
    let answer = [msg("m1", C1, ANN, "one", "2026-11-24T10:00:00Z")];
    boot({ [`GET ${P}/chat/conversations/${C1}/messages`]: () => ({ body: { messages: [...answer].reverse(), page: page() } }) });
    vi.useFakeTimers();
    const got: string[] = [];
    const stop = subscribeChatMessages({ conversationId: C1 }, (m) => got.push(m.body ?? ""));
    expect(api.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(got).toEqual(["one"]);
    expect(api.calls[0]!.query.get("limit")).toBe(String(POLL_MESSAGES));
    answer = [...answer, msg("m2", C1, ANN, "two", "2026-11-24T10:00:05Z"), msg("m3", C1, BOB, "three", "2026-11-24T10:00:06Z")];
    await vi.advanceTimersByTimeAsync(4_500);
    expect(got).toEqual(["one", "two", "three"]);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(got).toEqual(["one", "two", "three"]);
    stop();
    const before = api.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.calls.length).toBe(before);
  });

  it("the school scope reads the newest message of a chat whose last_message_at moved, and nothing at first", async () => {
    let last = "2026-11-24T10:00:00Z";
    boot({
      [`GET ${P}/chat/conversations`]: () => ({ body: { conversations: [conv(C1, ANN, last), conv(C2, BOB, null)], page: page() } }),
      [`GET ${P}/chat/conversations/${C1}/messages`]: () => ({ body: { messages: [msg("m2", C1, ANN, "new one", last)], page: page() } }),
    });
    vi.useFakeTimers();
    const got: string[] = [];
    const stop = subscribeChatMessages({ tenantId: T }, (m) => got.push(m.body ?? ""));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual([]);
    expect(api.callsTo(`GET ${P}/chat/conversations/${C1}/messages`)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual([]);
    last = "2026-11-24T10:05:00Z";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual(["new one"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual(["new one"]);
    stop();
  });

  it("the school scope reports a chat that was started since", async () => {
    let list = [conv(C1, ANN, null)];
    boot({
      [`GET ${P}/chat/conversations`]: () => ({ body: { conversations: list, page: page() } }),
      [`GET ${P}/chat/conversations/${C2}/messages`]: { body: { messages: [msg("m1", C2, BOB, "hello there")], page: page() } },
    });
    vi.useFakeTimers();
    const got: string[] = [];
    const stop = subscribeChatMessages({ tenantId: T }, (m) => got.push(m.body ?? ""));
    await vi.advanceTimersByTimeAsync(10_000);
    list = [conv(C2, BOB, "2026-11-24T10:00:00Z"), ...list];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual(["hello there"]);
    stop();
  });
});

describe("parent chats on the API", () => {
  it("reads parent contacts from /me/chat-contacts without calling GET /staff", async () => {
    boot({
      [`GET ${P}/me/chat-contacts`]: {
        body: {
          contacts: [
            {
              user_id: ANN,
              full_name: "Ann Mwangi",
              role: "teacher",
              teaches: [
                { learner_id: "l1", class_name: "Form 2 East", subject: null },
                { learner_id: "l1", class_name: "Form 2 East", subject: "Mathematics" },
              ],
            },
            {
              user_id: BOB,
              full_name: "Principal",
              role: "school_admin",
              teaches: [],
            },
          ],
        },
      },
      [`GET ${P}/staff`]: refused("forbidden", 403),
      [`GET ${P}/chat/conversations`]: { body: { conversations: [conv(C1, ANN, "2026-11-24T10:00:00Z", { unread_count: 1, last_message: lastMsg("m1", ANN, "Good morning") })], page: page() } },
    });

    expect(await fetchChatContacts("parent")).toEqual([
      { profileId: ANN, name: "Ann Mwangi", role: "teacher", avatarUrl: null, detail: "Class teacher · Form 2 East, Mathematics · Form 2 East" },
      { profileId: BOB, name: "Principal", role: "school_admin", avatarUrl: null, detail: "School office" },
    ]);

    const convs = await fetchMyConversations("parent");
    expect(convs[0]).toMatchObject({ id: C1, otherName: "Ann Mwangi", nameKnown: true, lastBody: "Good morning", unread: 1 });

    const people = await fetchConversationPeople(C1, "parent");
    expect(people).toEqual([{ profileId: ANN, name: "Ann Mwangi", role: "teacher", avatarUrl: null }]);

    expect(api.callsTo(`GET ${P}/staff`)).toHaveLength(0);
    expect(api.callsTo(`GET ${P}/me/chat-contacts`)).toHaveLength(1);
  });
});
