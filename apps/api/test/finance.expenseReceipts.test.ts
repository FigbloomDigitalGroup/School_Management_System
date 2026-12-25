import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_EXPENSE_RECEIPTS } from "../src/modules/finance/expenseReceipts.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { OWNER_RESOURCE_TYPES } from "../src/modules/storage/ownerTypes.js";
import { InMemoryStorageProvider, setStorageProviderForTesting } from "../src/modules/storage/storageProvider.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Receipts on an expense (docs/EXPENSES.md, migration 215): a photo or a PDF in the school's file storage whose owner is the expense. Who may add,
 * open and remove one (negative first), what is taken, what the expense then shows, and that a cancelled expense keeps what it has. The files are
 * kept in memory here: declaring one, its bytes arriving and finishing it are three separate steps, as they are for a browser.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const MIB = 1024 * 1024;
const PHOTO = Buffer.from("\xff\xd8\xff\xe0 a photo of a receipt", "latin1");

describe("receipts on an expense", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let files: InMemoryStorageProvider;
  let food = "";
  const tokens: Record<string, string> = {};
  const people: Record<string, string> = {};
  const spec = loadSpec();
  const A = () => ids.tenantA;

  const owner = async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<R>(sql, params)).rows;
  const api = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: unknown, who = "admin", tenant = A()) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(who === "nobody" ? {} : { authorization: `Bearer ${tokens[who]}` }), "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const ok = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: unknown, status = 200, who = "admin") => {
    const res = await api(method, path, payload, who);
    expect(res.statusCode, `${who} ${method} ${path} ${res.body}`).toBe(status);
    return res.body === "" ? {} : (res.json() as Json);
  };

  const spend = async (over: Json = {}) =>
    (await ok("POST", "/finance/expenses", { spent_on: "2026-02-10", category_id: food, amount_minor: ksh(1_500), payee: "Mwea Rice Millers", method: "cash", ...over }, 201)).expense as Json;
  const cancel = (expenseId: string) => ok("POST", `/finance/expenses/${expenseId}/void`, { reason: "Recorded twice" });
  /** The expense as the list shows it now. */
  const shown = async (expenseId: string) => ((await ok("GET", "/finance/expenses")).expenses as Json[]).find((e) => e.id === expenseId)!;
  const names = async (expenseId: string) => ((await shown(expenseId)).receipts as Json[]).map((r) => r.file_name);

  const declared = (expenseId: string | null, over: Json = {}): Json => ({
    owner_resource_type: "expense_receipt",
    owner_resource_id: expenseId,
    original_filename: "receipt.jpg",
    content_type: "image/jpeg",
    byte_size: PHOTO.byteLength,
    ...over,
  });
  const start = async (expenseId: string, name = "receipt.jpg", who = "admin") =>
    (await ok("POST", "/storage/objects", declared(expenseId, { original_filename: name }), 201, who)).object.id as string;
  /** The browser's own step: the bytes go straight to the storage. */
  const arrive = async (objectId: string) => {
    const [row] = await owner<{ object_key: string; content_type: string }>(`SELECT object_key, content_type FROM storage_objects WHERE id = $1`, [objectId]);
    await files.putObject({ tenantId: A(), objectKey: row!.object_key, contentType: row!.content_type, body: PHOTO });
    return row!.object_key;
  };
  const finish = (objectId: string, who = "admin") => api("POST", `/storage/objects/${objectId}/complete`, {}, who);
  const add = async (expenseId: string, name = "receipt.jpg", who = "admin") => {
    const id = await start(expenseId, name, who);
    await arrive(id);
    const res = await finish(id, who);
    expect(res.statusCode, `${who} finish ${res.body}`).toBe(200);
    return id;
  };
  const open = (objectId: string, who = "admin", tenant = A()) => api("POST", `/storage/objects/${objectId}/download-url`, undefined, who, tenant);
  const remove = (objectId: string, who = "admin", tenant = A()) => api("DELETE", `/storage/objects/${objectId}`, undefined, who, tenant);
  const everyFile = async () => (await owner<{ all: string }>(`SELECT coalesce(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id), '') AS all FROM storage_objects x`))[0]!.all;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const hash = await hashPassword(PASSWORD);
    const login = async (body: Json) => {
      const res = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().token as string;
    };
    const user = async (name: string, email: string | null = null) =>
      (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [email, hash, name]))[0]!.id;
    const member = async (key: string, role: string, loginId: string, name: string, areas: string[] = []) => {
      people[key] = await user(name);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [people[key], A(), role, loginId]);
      for (const area of areas) await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, $3)`, [A(), people[key], area]);
      tokens[key] = await login({ tenantId: A(), loginId, password: PASSWORD });
    };
    tokens.admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    tokens.teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    tokens.parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    tokens.orgAdmin = await login({ email: "orgadmin@example.com", password: PASSWORD });
    await member("bursar", "staff", "ST-0301", "Bea Bursar", ["fees"]);
    // other staff, with the areas whose files they may handle: documents and photos, and school work
    await member("office", "staff", "ST-0302", "Pat People", ["people", "academics", "inventory"]);
    await member("driver", "driver", "DR-0301", "Dan Driver");
    await member("student", "student", "SD-0301", "Lee Learner");
    people.adminB = await user("Bo Admin", "receipts-admin-b@example.com");
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0301')`, [people.adminB, ids.tenantB]);
    tokens.adminB = await login({ email: "receipts-admin-b@example.com", password: PASSWORD });
    food = (await owner<{ id: string }>(`SELECT id FROM finance_expense_categories WHERE tenant_id = $1 AND name = 'Food'`, [A()]))[0]!.id;
  }, 240_000);
  afterAll(async () => {
    setStorageProviderForTesting(null);
    await ctx.app.close();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    await owner(`DELETE FROM file_attachments`);
    await owner(`DELETE FROM storage_objects`);
    await owner(`DELETE FROM finance_expenses`);
    files = new InMemoryStorageProvider();
    setStorageProviderForTesting(files);
  });

  it("a teacher, other staff, a driver, a parent, a student and an organisation administrator without a delegation can do nothing with one", async () => {
    const expense = await spend();
    const receipt = await add(expense.id);
    const half = await start(expense.id, "half.jpg");
    await arrive(half);
    const before = await everyFile();
    for (const who of ["teacher", "office", "driver", "parent", "student", "orgAdmin"]) {
      const answers = {
        add: await api("POST", "/storage/objects", declared(expense.id), who),
        finish: await finish(half, who),
        look: await api("GET", `/storage/objects/${receipt}`, undefined, who),
        open: await open(receipt, who),
        remove: await remove(receipt, who),
      };
      for (const [what, res] of Object.entries(answers)) {
        expect(res.statusCode, `${who} ${what} ${res.body}`).toBe(403);
        expect(res.body, `${who} ${what}`).not.toContain("receipt.jpg");
      }
    }
    expect((await api("POST", "/storage/objects", declared(expense.id), "nobody")).statusCode).toBe(401);
    expect((await open(receipt, "nobody")).statusCode).toBe(401);
    expect(await everyFile()).toBe(before);
    expect(files.store.size).toBe(2);
  });

  it("the read permission alone opens a receipt and changes nothing", async () => {
    const expense = await spend();
    const receipt = await add(expense.id);
    await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('driver', 'resource.expense.read')`);
    try {
      expect((await open(receipt, "driver")).statusCode).toBe(200);
      expect(((await ok("GET", "/finance/expenses", undefined, 200, "driver")).expenses as Json[])[0]!.receipts).toHaveLength(1);
      expect((await api("POST", "/storage/objects", declared(expense.id), "driver")).statusCode).toBe(403);
      expect((await remove(receipt, "driver")).statusCode).toBe(403);
    } finally {
      await owner(`DELETE FROM role_permissions WHERE role = 'driver' AND permission_code = 'resource.expense.read'`);
    }
    expect(await names(expense.id)).toEqual(["receipt.jpg"]);
  });

  it("another school reaches neither the expense nor its receipts", async () => {
    const expense = await spend();
    const receipt = await add(expense.id);
    const before = await everyFile();
    // in school A's name
    expect((await api("POST", "/storage/objects", declared(expense.id), "adminB")).statusCode).toBe(403);
    expect((await open(receipt, "adminB")).statusCode).toBe(403);
    // in their own school's name, with school A's ids
    expect((await api("POST", "/storage/objects", declared(expense.id), "adminB", ids.tenantB)).statusCode).toBe(400);
    expect((await open(receipt, "adminB", ids.tenantB)).statusCode).toBe(404);
    expect((await remove(receipt, "adminB", ids.tenantB)).statusCode).toBe(404);
    expect(await everyFile()).toBe(before);
  });

  it("an expense shows its receipts in the order they were added: the file, its size, who added it and when", async () => {
    const expense = await spend();
    expect(expense.receipts).toEqual([]);
    const first = await add(expense.id, "front.jpg", "bursar");
    const second = await add(expense.id, "back.jpg");
    const other = await spend({ payee: "Kimathi Stores" });

    const list = await ok("GET", "/finance/expenses");
    const errs = validate(spec, responseSchema(spec, "GET", "/v1/tenants/{tenantId}/finance/expenses", 200), list);
    expect(errs, errs.join("; ")).toEqual([]);
    const now = (list.expenses as Json[]).find((e) => e.id === expense.id)!;
    expect(now.receipts).toEqual([
      { id: first, file_name: "front.jpg", content_type: "image/jpeg", byte_size: PHOTO.byteLength, added_at: expect.stringMatching(/^\d{4}-.*Z$/), added_by_name: "Bea Bursar" },
      expect.objectContaining({ id: second, file_name: "back.jpg" }),
    ]);
    expect((list.expenses as Json[]).find((e) => e.id === other.id)!.receipts).toEqual([]);
    // a receipt is not a correction, and is in no figure
    expect(now).toEqual({ ...expense, receipts: now.receipts });
    expect(list.totals).toEqual({ count: 2, amount_minor: ksh(3_000), voided_count: 0 });
    // the answers of a correction and of a cancellation have them too
    expect(((await ok("PATCH", `/finance/expenses/${expense.id}`, { note: "Two sacks" })).expense as Json).receipts).toEqual(now.receipts);
    expect(((await cancel(expense.id)).expense as Json).receipts).toEqual(now.receipts);
  });

  it("a file still on its way up, one that did not arrive whole and one removed again are not shown", async () => {
    const expense = await spend();
    const waiting = await start(expense.id, "waiting.jpg");
    const broken = (await ok("POST", "/storage/objects", declared(expense.id, { original_filename: "broken.jpg", byte_size: PHOTO.byteLength + 1 }), 201)).object.id as string;
    await arrive(broken);
    expect((await finish(broken)).statusCode).toBe(409);
    const removed = await add(expense.id, "wrong photo.jpg");
    const key = await arrive(removed);
    expect((await remove(removed, "bursar")).statusCode).toBe(204);

    expect(await names(expense.id)).toEqual([]);
    expect(files.store.has(key), "the file itself is gone").toBe(false);
    const kept = await owner(`SELECT id, status, deleted_by FROM storage_objects WHERE id = ANY($1::uuid[])`, [[waiting, broken, removed]]);
    expect(kept.find((r) => r.id === removed), "who removed it is still known").toMatchObject({ status: "deleted", deleted_by: people.bursar });
    // the one still on its way becomes a receipt when it arrives
    await arrive(waiting);
    expect((await finish(waiting)).statusCode).toBe(200);
    expect(await names(expense.id)).toEqual(["waiting.jpg"]);
  });

  it("takes a photo or a PDF of up to 10 MB, for an expense of this school and nothing else", async () => {
    const expense = await spend();
    const income = (await ok("POST", "/finance/other-income", { received_on: "2026-02-10", source: "Rotary Club", amount_minor: ksh(900), method: "bank" }, 201)).other_income_entry as Json;
    const refused: Array<[string, Json]> = [
      ["a spreadsheet", declared(expense.id, { content_type: "text/csv" })],
      ["a Word document", declared(expense.id, { content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })],
      ["a web page", declared(expense.id, { content_type: "text/html" })],
      ["a drawing that can carry a script", declared(expense.id, { content_type: "image/svg+xml" })],
      ["a file over 10 MB", declared(expense.id, { byte_size: 10 * MIB + 1 })],
      ["no expense", declared(null)],
      ["an expense that is not there", declared(randomUUID())],
      ["an other-income entry", declared(income.id)],
    ];
    for (const [what, payload] of refused) {
      const res = await api("POST", "/storage/objects", payload);
      expect(res.statusCode, `${what} ${res.body}`).toBe(400);
    }
    expect(await owner(`SELECT 1 FROM storage_objects`)).toEqual([]);
    for (const content_type of ["image/jpeg", "image/png", "image/webp", "application/pdf"]) {
      expect((await api("POST", "/storage/objects", declared(expense.id, { content_type, byte_size: 10 * MIB }))).statusCode, content_type).toBe(201);
    }
  });

  it("the database knows every kind of stored file the API does, and refuses a receipt of no expense", async () => {
    const row = (type: string, ownerId: string | null) =>
      owner(`INSERT INTO storage_objects (tenant_id, owner_resource_type, owner_resource_id, original_filename, content_type, byte_size) VALUES ($1, $2, $3, 'x.pdf', 'application/pdf', 1)`, [A(), type, ownerId]);
    for (const type of OWNER_RESOURCE_TYPES) await row(type, randomUUID());
    await expect(row("something_else", randomUUID())).rejects.toMatchObject({ code: "23514" });
    await expect(row("expense_receipt", null)).rejects.toMatchObject({ code: "23514" });
  });

  it("a cancelled expense keeps its receipts: they open, and none is added or removed", async () => {
    const expense = await spend();
    const receipt = await add(expense.id);
    const late = await start(expense.id, "late.jpg");
    await arrive(late);
    await cancel(expense.id);

    const refusals = { add: await api("POST", "/storage/objects", declared(expense.id)), finish: await finish(late), remove: await remove(receipt) };
    for (const [what, res] of Object.entries(refusals)) {
      expect(res.statusCode, `${what} ${res.body}`).toBe(409);
      expect(res.json().error.message, what).toBe("This expense was cancelled: its receipts can no longer be changed");
    }
    expect((await open(receipt, "bursar")).statusCode).toBe(200);
    expect(await names(expense.id)).toEqual(["receipt.jpg"]);
    expect(files.store.size, "nothing was taken out of the storage").toBe(2);
    // the one that came too late is no receipt: it can be cleared away
    expect((await remove(late)).statusCode).toBe(204);
    expect(files.store.size).toBe(1);
  });

  it(`keeps at most ${MAX_EXPENSE_RECEIPTS}: of two that arrive together at the limit one gets in, and removing one makes room`, async () => {
    const expense = await spend();
    const kept: string[] = [];
    for (let n = 1; n < MAX_EXPENSE_RECEIPTS; n++) kept.push(await add(expense.id, `page ${n}.jpg`));
    const [a, b] = [await start(expense.id, "a.jpg"), await start(expense.id, "b.jpg")];
    await arrive(a);
    await arrive(b);
    const both = await Promise.all([finish(a), finish(b, "bursar")]);
    expect(both.map((r) => r.statusCode).sort(), both.map((r) => r.body).join(" ")).toEqual([200, 409]);
    expect(await names(expense.id)).toHaveLength(MAX_EXPENSE_RECEIPTS);

    const full = await api("POST", "/storage/objects", declared(expense.id));
    expect(full.statusCode, full.body).toBe(409);
    expect(full.json().error.message).toBe(`An expense keeps at most ${MAX_EXPENSE_RECEIPTS} receipts: remove one first`);
    // another expense has its own
    await add((await spend({ payee: "Kimathi Stores" })).id);
    expect((await remove(kept[0]!)).statusCode).toBe(204);
    await add(expense.id, "last.jpg");
    expect(await names(expense.id)).toHaveLength(MAX_EXPENSE_RECEIPTS);
  });

  it("a receipt that arrives while another takes the last place, or while the expense is being cancelled, waits for it and is refused", async () => {
    /** Until a request stands behind the lock on the expense: the order below is then forced, not a matter of luck. */
    const someoneWaits = async () => {
      for (let i = 0; i < 100; i++) {
        const waiting = await owner(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%finance_expenses%FOR UPDATE'`);
        if (waiting.length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      throw new Error("no request waited for the expense");
    };
    const first = "UPDATE storage_objects SET status = 'available' WHERE owner_resource_id = $1 AND original_filename = 'first.jpg'";
    const cancelled = "UPDATE finance_expenses SET voided_at = now(), voided_by = created_by, void_reason = 'Recorded twice' WHERE id = $1";
    for (const [what, change, message] of [
      ["the last place", first, `An expense keeps at most ${MAX_EXPENSE_RECEIPTS} receipts: remove one first`],
      ["a cancellation", cancelled, "This expense was cancelled: its receipts can no longer be changed"],
    ] as const) {
      const expense = await spend();
      for (let n = 1; n < MAX_EXPENSE_RECEIPTS; n++) await add(expense.id, `page ${n}.jpg`);
      await arrive(await start(expense.id, "first.jpg"));
      const late = await start(expense.id, "late.jpg");
      await arrive(late);
      const other = await ctx.pool.connect();
      try {
        await other.query("BEGIN");
        await other.query("SELECT 1 FROM finance_expenses WHERE id = $1 FOR UPDATE", [expense.id]);
        await other.query(change, [expense.id]);
        const answer = finish(late, "bursar");
        await someoneWaits();
        await other.query("COMMIT");
        const res = await answer;
        expect(res.statusCode, `${what} ${res.body}`).toBe(409);
        expect(res.json().error.message, what).toBe(message);
      } finally {
        await other.query("ROLLBACK").catch(() => undefined);
        other.release();
      }
      expect(await names(expense.id), what).not.toContain("late.jpg");
    }
  });

  it("a receipt cannot be attached to something else, so removing an attachment never takes a receipt away", async () => {
    const expense = await spend();
    const receipt = await add(expense.id);
    const res = await api("POST", "/attachments", { owner_type: "announcement", owner_id: randomUUID(), storage_object_id: receipt, title: "Notice" });
    expect(res.statusCode, res.body).toBe(400);
    expect(await owner(`SELECT 1 FROM file_attachments`)).toEqual([]);
  });
});
