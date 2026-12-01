import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { canReadMyItems, inventoryCapabilities } from "../capabilities";
import {
  closeInventoryIssue, fetchInventory, fetchInventoryIssues, fetchInventoryPeople, fetchMyInventory,
  issueInventoryItem, issueInventoryToClass, saveInventoryItem, setItemRetired, type InventoryItemInput,
} from "../inventory";
import { fetchInventoryItem } from "../inventoryPaging";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { inventoryIssueFromApi, inventoryItemFromApi, inventoryItemPatch } from "./inventoryApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const I1 = "i1111111-1111-4111-8111-111111111111";
const I2 = "i2222222-2222-4222-8222-222222222222";
const S1 = "51111111-1111-4111-8111-111111111111";
const S2 = "52222222-2222-4222-8222-222222222222";
const U_STAFF = "61111111-1111-4111-8111-111111111111";
const ISS1 = "71111111-1111-4111-8111-111111111111";
const ISS2 = "72222222-2222-4222-8222-222222222222";

const stamp = { created_at: "2026-11-20T08:00:00Z", updated_at: "2026-11-20T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

const apiItem = (o: Record<string, unknown> = {}) => ({
  id: I1,
  tenant_id: T,
  name: "KLB Biology Form 2",
  category: "textbooks",
  tracking: "stock",
  quantity: 10,
  asset_tag: "BIO-F2",
  condition: "good",
  location: "Library store",
  retired_at: null,
  unit: null,
  consumable: false,
  reorder_level: null,
  purchased_on: null,
  unit_cost_cents: null,
  notes: null,
  ...stamp,
  ...o,
});

const apiIssue = (o: Record<string, unknown> = {}) => ({
  id: ISS1,
  tenant_id: T,
  item_id: I1,
  learner_id: S1,
  holder_user_id: null,
  quantity: 2,
  status: "out",
  issued_at: "2026-11-22T09:00:00Z",
  due_on: "2026-12-31",
  closed_at: null,
  ...o,
});

const apiLearner = (o: Record<string, unknown> = {}) => ({
  id: S1, tenantId: T, admission_no: "ADM-1001", full_name: "Amina Ochieng", gender: "female",
  date_of_birth: "2011-03-14", boarding: false, active: true, archived_at: null, ...stamp, ...o,
});

const apiStaff = (o: Record<string, unknown> = {}) => ({
  id: "81111111-1111-4111-8111-111111111111", tenantId: T, full_name: "David Kamau",
  staff_title: "Senior Mathematics Teacher", classification: "teacher",
  phone: null, email: "teacher@alliance.sc.ke", userId: U_STAFF, active: true, archived_at: null, ...stamp, ...o,
});

const apiYear = (o: Record<string, unknown> = {}) => ({
  id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o,
});

const apiClass = (o: Record<string, unknown> = {}) => ({
  id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 1 East", form_level: 1, education_level: "secondary",
  pathway: null, stream: "East", class_teacher_staff_id: null, active: true, archived_at: null, ...stamp, ...o,
});

let api: FakeApi;
const P = `/v1/tenants/${T}`;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U_STAFF }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("capabilities, mappers, and feeCharges guards", () => {
  it("turns item editing, restoring, cost and notes, issue history, hand-out notes and charging to fees on for the API, and leaves Supabase as it was", () => {
    initBackend({ kind: "supabase" });
    expect(inventoryCapabilities()).toEqual({
      editItem: true, unretireItem: true, itemCostAndNotes: true, issueHistory: true, issueNote: true, chargeToFees: true, stockMovements: true,
      stockInsights: true, sickBayUsesStock: true, reportMaxDays: null, termDatesNeedAcademics: false,
    });
    initBackend({ kind: "api", apiUrl: BASE });
    expect(inventoryCapabilities()).toEqual({
      editItem: true, unretireItem: true, itemCostAndNotes: true, issueHistory: true, issueNote: true, chargeToFees: true, stockMovements: true,
      stockInsights: false, sickBayUsesStock: false, reportMaxDays: 366, termDatesNeedAcademics: true,
    });
  });

  it("maps API items and issues to shared domain types", () => {
    expect(inventoryItemFromApi(apiItem() as never)).toMatchObject({
      id: I1, name: "KLB Biology Form 2", category: "textbooks", tracking: "stock", quantity: 10,
      asset_tag: "BIO-F2", location: "Library store", purchased_on: null, unit_cost_cents: null, notes: null,
    });
    // purchase date, price in cents and notes come from the API (and read as "none" from an API that does not send them)
    expect(inventoryItemFromApi(apiItem({ purchased_on: "2026-02-03", unit_cost_cents: 14950, notes: "Donated by the PTA" }) as never)).toMatchObject({
      purchased_on: "2026-02-03", unit_cost_cents: 14950, notes: "Donated by the PTA",
    });
    const { purchased_on: _p, unit_cost_cents: _c, notes: _n, ...old } = apiItem();
    expect(inventoryItemFromApi(old as never)).toMatchObject({ purchased_on: null, unit_cost_cents: null, notes: null });
    // a stock line's unit, consumable flag and reorder level come from the API (and read as "none" from an API that does not send them)
    expect(inventoryItemFromApi(apiItem({ unit: "kg", consumable: true, reorder_level: 10 }) as never)).toMatchObject({ unit: "kg", consumable: true, reorder_level: 10 });
    expect(inventoryItemFromApi(apiItem() as never)).toMatchObject({ unit: null, consumable: false, reorder_level: null });
    expect(inventoryIssueFromApi(apiIssue() as never)).toMatchObject({
      id: ISS1, item_id: I1, student_id: S1, profile_id: null, quantity: 2, status: "out", due_on: "2026-12-31", note: null,
    });
    // the hand-out note comes from the API (and reads as "none" from an API that does not send it)
    expect(inventoryIssueFromApi(apiIssue({ note: "Cover torn on arrival" }) as never).note).toBe("Cover torn on arrival");
    expect(inventoryIssueFromApi(apiIssue({ note: null, closed_at: "2026-11-25T10:00:00Z", status: "lost" }) as never)).toMatchObject({ note: null, status: "lost", closed_at: "2026-11-25T10:00:00Z" });
  });
});

describe("fetchInventory, fetchInventoryIssues, and fetchMyInventory on API", () => {
  it("computes out and available counts per item and sorts alphabetically", async () => {
    boot({
      [`GET ${P}/inventory/items`]: list("items", [
        apiItem({ id: I2, name: "Projector", category: "ict", tracking: "asset", quantity: 1, asset_tag: "PRJ-1" }),
        apiItem({ id: I1, name: "Biology Book", quantity: 10 }),
      ]),
      [`GET ${P}/inventory/issues`]: list("issues", [
        apiIssue({ id: ISS1, item_id: I1, quantity: 3 }),
        apiIssue({ id: ISS2, item_id: I2, learner_id: null, holder_user_id: U_STAFF, quantity: 1 }),
      ]),
    });

    const items = await fetchInventory(T);
    expect(items.map((i) => [i.name, i.out, i.available])).toEqual([
      ["Biology Book", 3, 7],
      ["Projector", 1, 0],
    ]);
    // what is out is the API's default list: no status is asked for
    expect(api.callsTo(`GET ${P}/inventory/issues`)[0]?.query.has("status")).toBe(false);
  });

  it("hydrates issue rows with item, learner, and staff details and tolerates 403 on directory reads", async () => {
    boot({
      [`GET ${P}/inventory/issues`]: list("issues", [
        apiIssue({ id: ISS1, item_id: I1, learner_id: S1, holder_user_id: null }),
        apiIssue({ id: ISS2, item_id: I1, learner_id: null, holder_user_id: U_STAFF, quantity: 1 }),
      ]),
      [`GET ${P}/inventory/items`]: list("items", [apiItem()]),
      [`GET ${P}/learners`]: list("learners", [apiLearner()]),
      [`GET ${P}/staff`]: list("staff", [apiStaff()]),
    });

    const rows = await fetchInventoryIssues(T);
    expect(rows.map((r) => [r.holderKind, r.holderName, r.holderDetail, r.itemName])).toEqual([
      ["learner", "Amina Ochieng", "ADM ADM-1001", "KLB Biology Form 2"],
      ["staff", "David Kamau", "Senior Mathematics Teacher", "KLB Biology Form 2"],
    ]);

    boot({
      [`GET ${P}/inventory/issues`]: list("issues", [apiIssue()]),
      [`GET ${P}/inventory/items`]: list("items", [apiItem()]),
      [`GET ${P}/learners`]: refused("forbidden", 403),
      [`GET ${P}/staff`]: refused("forbidden", 403),
    });

    const fallback = await fetchInventoryIssues(T);
    expect(fallback[0]?.holderName).toBe("Unknown");
  });

  it("reads the whole history with its notes, and names an item that was written off since by reading it by its id", async () => {
    boot({
      [`GET ${P}/inventory/issues`]: list("issues", [
        apiIssue({ id: ISS1, item_id: I1, status: "lost", closed_at: "2026-11-25T10:00:00Z", note: "Family to replace it" }),
        apiIssue({ id: ISS2, item_id: I2, status: "returned", closed_at: "2026-11-24T10:00:00Z" }),
      ]),
      // the second item is written off, so the register list leaves it out
      [`GET ${P}/inventory/items`]: list("items", [apiItem()]),
      [`GET ${P}/inventory/items/${I2}`]: { body: { item: apiItem({ id: I2, name: "Old projector", retired_at: "2026-11-01T00:00:00Z" }) } },
      [`GET ${P}/learners`]: list("learners", [apiLearner()]),
      [`GET ${P}/staff`]: list("staff", [apiStaff()]),
    });

    const rows = await fetchInventoryIssues(T);
    expect(api.callsTo(`GET ${P}/inventory/issues`)[0]?.query.get("status")).toBe("all");
    expect(rows.map((r) => [r.status, r.itemName, r.note])).toEqual([
      ["lost", "KLB Biology Form 2", "Family to replace it"],
      ["returned", "Old projector", null],
    ]);
    expect(api.callsTo(`GET ${P}/inventory/items/${I2}`)).toHaveLength(1);
    expect(api.callsTo(`GET ${P}/inventory/items/${I1}`)).toHaveLength(0);
  });

  it("leaves the name unknown when a written-off item cannot be read, and still lists the issue", async () => {
    boot({
      [`GET ${P}/inventory/issues`]: list("issues", [apiIssue({ id: ISS2, item_id: I2, status: "returned", closed_at: "2026-11-24T10:00:00Z" })]),
      [`GET ${P}/inventory/items`]: list("items", [apiItem()]),
      [`GET ${P}/inventory/items/${I2}`]: refused("not_found", 404),
      [`GET ${P}/learners`]: list("learners", [apiLearner()]),
      [`GET ${P}/staff`]: list("staff", []),
    });
    const rows = await fetchInventoryIssues(T);
    expect(rows.map((r) => r.itemName)).toEqual(["Unknown item"]);
  });

  it("filters fetchMyInventory to the caller's holder_user_id", async () => {
    boot({
      [`GET ${P}/inventory/issues`]: list("issues", [
        apiIssue({ id: ISS1, learner_id: S1, holder_user_id: null }),
        apiIssue({ id: ISS2, learner_id: null, holder_user_id: U_STAFF, quantity: 1 }),
      ]),
      [`GET ${P}/inventory/items`]: list("items", [apiItem()]),
    });

    const mine = await fetchMyInventory(U_STAFF);
    expect(mine.map((r) => r.id)).toEqual([ISS2]);
  });
});

describe("saveInventoryItem, setItemRetired, issueInventoryItem, and closeInventoryIssue on API", () => {
  const input = {
    name: "  Microscope  ",
    category: "lab_equipment" as const,
    tracking: "asset" as const,
    quantity: 5,
    asset_tag: "LAB-01",
    condition: "new" as const,
    location: "Lab 1",
    purchased_on: null,
    unit_cost_cents: null,
    notes: null,
  };

  it("creates an item forcing quantity=1 for assets and translates duplicate asset_tag conflicts", async () => {
    boot({
      [`POST ${P}/inventory/items`]: { status: 201, body: { item: apiItem({ tracking: "asset", quantity: 1 }) } },
    });

    await saveInventoryItem(T, input);
    expect(api.calls[0]?.body).toEqual({
      name: "Microscope",
      category: "lab_equipment",
      tracking: "asset",
      quantity: 1,
      asset_tag: "LAB-01",
      condition: "new",
      location: "Lab 1",
      purchased_on: null,
      unit_cost_cents: null,
      notes: null,
    });

    boot({
      [`POST ${P}/inventory/items`]: refused("conflict", 409, "An inventory item with this asset_tag already exists"),
    });
    await expect(saveInventoryItem(T, input)).rejects.toThrow("Another item already has that asset tag.");
  });

  it("adds a stock line with its unit, consumable flag and reorder level, and may start it at 0", async () => {
    boot({
      [`POST ${P}/inventory/items`]: { status: 201, body: { item: apiItem({ unit: "kg", consumable: true, reorder_level: 20, quantity: 0 }) } },
    });
    await saveInventoryItem(T, {
      ...input, name: "Rice", category: "kitchen", tracking: "stock", quantity: 0, asset_tag: null, location: null, unit: " kg ", consumable: true, reorder_level: 20,
    });
    expect(api.calls[0]?.body).toEqual({
      name: "Rice", category: "kitchen", tracking: "stock", quantity: 0, asset_tag: null, condition: "new", location: null, unit: "kg", consumable: true, reorder_level: 20,
      purchased_on: null, unit_cost_cents: null, notes: null,
    });

    // a plain stock line (textbooks) says no unit and not consumable; blank unit and no reorder level are null
    await saveInventoryItem(T, { ...input, name: "Atlas", category: "textbooks", tracking: "stock", quantity: 12, unit: "", consumable: false, reorder_level: null });
    expect(api.calls[1]?.body).toMatchObject({ quantity: 12, unit: null, consumable: false, reorder_level: null });
  });

  it("adds an item with its purchase date, price in cents and trimmed notes", async () => {
    boot({
      [`POST ${P}/inventory/items`]: { status: 201, body: { item: apiItem({ tracking: "asset", quantity: 1 }) } },
    });
    await saveInventoryItem(T, { ...input, purchased_on: "2026-02-03", unit_cost_cents: 8_500_000, notes: "  Donated by the PTA  " });
    expect(api.calls[0]?.body).toMatchObject({ purchased_on: "2026-02-03", unit_cost_cents: 8_500_000, notes: "Donated by the PTA" });
    // blank notes and no date say none; a price of 0 is a price (a donated item), not "no price"
    await saveInventoryItem(T, { ...input, purchased_on: "", unit_cost_cents: 0, notes: "   " });
    expect(api.calls[1]?.body).toMatchObject({ purchased_on: null, unit_cost_cents: 0, notes: null });
  });

  it("refuses a price that is not a whole number of cents or notes that are too long before asking the API", async () => {
    boot({});
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) {
      await expect(saveInventoryItem(T, { ...input, unit_cost_cents: bad })).rejects.toThrow("The price must be an amount of 0 or more.");
      await expect(saveInventoryItem(T, { ...input, unit_cost_cents: bad }, I1)).rejects.toThrow("The price must be an amount of 0 or more.");
    }
    await expect(saveInventoryItem(T, { ...input, notes: "x".repeat(2001) })).rejects.toThrow("Notes can be at most 2,000 characters.");
    await expect(saveInventoryItem(T, { ...input, notes: "x".repeat(2001) }, I1)).rejects.toThrow("Notes can be at most 2,000 characters.");
    expect(api.calls).toHaveLength(0);
    // the largest safe number of cents and 2,000 characters are accepted
    boot({ [`POST ${P}/inventory/items`]: { status: 201, body: { item: apiItem() } } });
    await saveInventoryItem(T, { ...input, unit_cost_cents: Number.MAX_SAFE_INTEGER, notes: "x".repeat(2000) });
    expect(api.calls).toHaveLength(1);
  });

  it("refuses a stock line with a negative or fractional count before asking the API", async () => {
    boot({});
    await expect(saveInventoryItem(T, { ...input, tracking: "stock", quantity: -1 })).rejects.toThrow("Quantity must be a whole number, 0 or more.");
    await expect(saveInventoryItem(T, { ...input, tracking: "stock", quantity: 2.5 })).rejects.toThrow("Quantity must be a whole number, 0 or more.");
    expect(api.calls).toHaveLength(0);
  });

  describe("editing an item (PATCH)", () => {
    const stockInput: InventoryItemInput = {
      name: "KLB Biology Form 2", category: "textbooks", tracking: "stock", quantity: 10, asset_tag: "BIO-F2", condition: "good",
      location: "Library store", purchased_on: null, unit_cost_cents: null, notes: null, unit: null, consumable: false, reorder_level: null,
    };
    const readItem = (o: Record<string, unknown> = {}): FakeRoute => ({ body: { item: apiItem(o) } });
    const patched: FakeRoute = { body: { item: apiItem() } };

    it("reads the item, then sends only the fields that changed, and never the count or the tracking type", async () => {
      boot({ [`GET ${P}/inventory/items/${I1}`]: readItem(), [`PATCH ${P}/inventory/items/${I1}`]: patched });
      await saveInventoryItem(T, {
        ...stockInput, name: "  KLB Biology Form 2 (revised)  ", quantity: 99, unit_cost_cents: 14950, purchased_on: "2026-02-03", notes: " Donated ",
      }, I1);
      expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${P}/inventory/items/${I1}`, `PATCH ${P}/inventory/items/${I1}`]);
      const body = api.calls[1]?.body as Record<string, unknown>;
      expect(body).toEqual({ name: "KLB Biology Form 2 (revised)", purchased_on: "2026-02-03", unit_cost_cents: 14950, notes: "Donated" });
      expect(body).not.toHaveProperty("quantity");
      expect(body).not.toHaveProperty("tracking");
    });

    it("changes a stock line's unit, consumable flag and reorder level, and can clear a price, a date, notes and a place", async () => {
      boot({
        [`GET ${P}/inventory/items/${I1}`]: readItem({ unit: "kg", consumable: true, reorder_level: 20, purchased_on: "2026-02-03", unit_cost_cents: 15000, notes: "Old note", location: "Store" }),
        [`PATCH ${P}/inventory/items/${I1}`]: patched,
      });
      await saveInventoryItem(T, { ...stockInput, location: " ", purchased_on: "", unit_cost_cents: null, notes: "", unit: " litres ", consumable: false, reorder_level: null }, I1);
      expect(api.calls[1]?.body).toEqual({
        location: null, purchased_on: null, unit_cost_cents: null, notes: null, unit: "litres", consumable: false, reorder_level: null,
      });
    });

    it("sends no unit, consumable flag or reorder level for an asset, even if the form held some", async () => {
      boot({
        [`GET ${P}/inventory/items/${I1}`]: readItem({ tracking: "asset", quantity: 1, name: "Projector" }),
        [`PATCH ${P}/inventory/items/${I1}`]: patched,
      });
      await saveInventoryItem(T, { ...stockInput, tracking: "asset", name: "Projector", condition: "fair", unit: "kg", consumable: true, reorder_level: 5 }, I1);
      expect(api.calls[1]?.body).toEqual({ condition: "fair" });
    });

    it("keeps the item's own tracking type when the form says otherwise", async () => {
      boot({ [`GET ${P}/inventory/items/${I1}`]: readItem(), [`PATCH ${P}/inventory/items/${I1}`]: patched });
      await saveInventoryItem(T, { ...stockInput, tracking: "asset", quantity: 1, condition: "poor" }, I1);
      expect(api.calls[1]?.body).toEqual({ condition: "poor" });
    });

    it("sends nothing when nothing changed", async () => {
      boot({ [`GET ${P}/inventory/items/${I1}`]: readItem(), [`PATCH ${P}/inventory/items/${I1}`]: patched });
      await saveInventoryItem(T, { ...stockInput, quantity: 3 }, I1);
      expect(api.calls.map((c) => c.method)).toEqual(["GET"]);
    });

    it("does not edit a written-off item", async () => {
      boot({ [`GET ${P}/inventory/items/${I1}`]: readItem({ retired_at: "2026-11-24T10:00:00Z" }), [`PATCH ${P}/inventory/items/${I1}`]: patched });
      await expect(saveInventoryItem(T, { ...stockInput, name: "New name" }, I1)).rejects.toThrow("That item is written off. Put it back on the register to change it.");
      expect(api.calls.map((c) => c.method)).toEqual(["GET"]);
    });

    it("says so for a duplicate tag, an item written off meanwhile, and passes any other answer on", async () => {
      boot({ [`GET ${P}/inventory/items/${I1}`]: readItem() });
      api.on(`PATCH ${P}/inventory/items/${I1}`, refused("conflict", 409, "An inventory item with this asset_tag already exists"));
      await expect(saveInventoryItem(T, { ...stockInput, asset_tag: "BIO-F3" }, I1)).rejects.toThrow("Another item already has that asset tag.");
      api.on(`PATCH ${P}/inventory/items/${I1}`, refused("conflict", 409, "Retired inventory items cannot be edited"));
      await expect(saveInventoryItem(T, { ...stockInput, name: "Other" }, I1)).rejects.toThrow("That item is written off. Put it back on the register to change it.");
      api.on(`PATCH ${P}/inventory/items/${I1}`, refused("forbidden", 403, "You may not do that"));
      await expect(saveInventoryItem(T, { ...stockInput, name: "Other" }, I1)).rejects.toThrow("You may not do that");
      api.on(`GET ${P}/inventory/items/${I1}`, refused("not_found", 404, "Inventory item not found"));
      await expect(saveInventoryItem(T, { ...stockInput, name: "Other" }, I1)).rejects.toThrow("Inventory item not found");
    });

    it("builds the patch from the server's item, field by field", () => {
      const current = apiItem({ unit: "kg", consumable: true, reorder_level: 20, purchased_on: "2026-02-03", unit_cost_cents: 15000, notes: "n" }) as never;
      const same: InventoryItemInput = {
        ...stockInput, unit: "kg", consumable: true, reorder_level: 20, purchased_on: "2026-02-03", unit_cost_cents: 15000, notes: "n",
      };
      expect(inventoryItemPatch(current, same)).toEqual({});
      expect(inventoryItemPatch(current, { ...same, category: "kitchen", asset_tag: null, condition: "broken", reorder_level: 0 })).toEqual({
        category: "kitchen", asset_tag: null, condition: "broken", reorder_level: 0,
      });
      // a price of 0 is a change from 15000, and from none
      expect(inventoryItemPatch(current, { ...same, unit_cost_cents: 0 })).toEqual({ unit_cost_cents: 0 });
      expect(inventoryItemPatch(apiItem() as never, { ...stockInput, unit_cost_cents: 0 })).toEqual({ unit_cost_cents: 0 });
    });
  });

  describe("putting a written-off item back", () => {
    it("restores with a bodyless POST, and retires with the retire route", async () => {
      boot({
        [`POST ${P}/inventory/items/${I1}/unretire`]: { status: 200, body: { item: apiItem() } },
        [`POST ${P}/inventory/items/${I1}/retire`]: { status: 200, body: { item: apiItem({ retired_at: "2026-11-24T10:00:00Z" }) } },
      });
      await setItemRetired(I1, false);
      expect(api.calls[0]?.path).toBe(`${P}/inventory/items/${I1}/unretire`);
      expect(api.calls[0]?.body).toBeUndefined();
      await setItemRetired(I1, true);
      expect(api.calls[1]?.path).toBe(`${P}/inventory/items/${I1}/retire`);
    });

    it("passes a refusal on (another school's item, or no permission)", async () => {
      boot({ [`POST ${P}/inventory/items/${I1}/unretire`]: refused("not_found", 404, "Inventory item not found") });
      await expect(setItemRetired(I1, false)).rejects.toThrow("Inventory item not found");
      api.on(`POST ${P}/inventory/items/${I1}/unretire`, refused("forbidden", 403, "no"));
      await expect(setItemRetired(I1, false)).rejects.toThrow("no");
    });
  });

  describe("opening one item (fetchInventoryItem)", () => {
    it("reads a written-off item by its id, with how many copies are out", async () => {
      boot({
        [`GET ${P}/inventory/items/${I1}`]: { body: { item: apiItem({ retired_at: "2026-11-24T10:00:00Z", unit_cost_cents: 14950, notes: "n" }) } },
        [`GET ${P}/inventory/issues`]: list("issues", [apiIssue({ quantity: 2 }), apiIssue({ id: ISS2, quantity: 1, status: "returned" }), apiIssue({ id: "x", item_id: I2, quantity: 5 })]),
      });
      const row = await fetchInventoryItem(I1);
      expect(row).toMatchObject({ id: I1, retired_at: "2026-11-24T10:00:00Z", unit_cost_cents: 14950, notes: "n", out: 2, available: 0 });
    });

    it("counts what is out against an active item, and says an unknown item is not on the register", async () => {
      boot({
        [`GET ${P}/inventory/items/${I1}`]: { body: { item: apiItem({ quantity: 10 }) } },
        [`GET ${P}/inventory/issues`]: list("issues", [apiIssue({ quantity: 3 })]),
      });
      expect(await fetchInventoryItem(I1)).toMatchObject({ out: 3, available: 7, retired_at: null });
      api.on(`GET ${P}/inventory/items/${I1}`, refused("not_found", 404, "Inventory item not found"));
      await expect(fetchInventoryItem(I1)).rejects.toThrow("That item is not on the register.");
    });
  });

  it("retires an item with a bodyless POST", async () => {
    boot({
      [`POST ${P}/inventory/items/${I1}/retire`]: { status: 200, body: { item: apiItem({ retired_at: "2026-11-24T10:00:00Z" }) } },
    });

    await setItemRetired(I1, true);
    expect(api.calls[0]?.path).toBe(`${P}/inventory/items/${I1}/retire`);
    expect(api.calls[0]?.body).toBeUndefined();
  });

  it("issues an item to a learner or staff holder and closes an issue", async () => {
    boot({
      [`POST ${P}/inventory/issues`]: { status: 201, body: { issue: apiIssue() } },
      [`POST ${P}/inventory/issues/${ISS1}/close`]: { status: 200, body: { issue: apiIssue({ status: "lost" }) } },
    });

    await issueInventoryItem({
      tenantId: T,
      itemId: I1,
      holder: { kind: "staff", profileId: U_STAFF },
      quantity: 1,
      dueOn: "2026-12-31",
      note: "  Cover torn on arrival  ",
    });
    // the note goes with the hand-out, trimmed
    expect(api.calls[0]?.body).toEqual({
      item_id: I1,
      learner_id: null,
      holder_user_id: U_STAFF,
      quantity: 1,
      due_on: "2026-12-31",
      note: "Cover torn on arrival",
    });

    await closeInventoryIssue(ISS1, "lost", "good", "  Never returned  ");
    expect(api.calls[1]?.body).toEqual({
      status: "lost",
      returned_condition: null,
      note: "Never returned",
    });
  });

  it("sends no note (null) for an empty one, and refuses a note over 1,000 characters before asking the API", async () => {
    boot({
      [`POST ${P}/inventory/issues`]: { status: 201, body: { issue: apiIssue() } },
      [`POST ${P}/inventory/issues/${ISS1}/close`]: { status: 200, body: { issue: apiIssue({ status: "returned" }) } },
    });
    const base = { tenantId: T, itemId: I1, holder: { kind: "learner" as const, studentId: S1 }, quantity: 1, dueOn: null };
    await issueInventoryItem({ ...base, note: "   " });
    expect(api.calls[0]?.body).toMatchObject({ note: null });

    await expect(issueInventoryItem({ ...base, note: "x".repeat(1001) })).rejects.toThrow("at most 1,000 characters");
    await expect(closeInventoryIssue(ISS1, "returned", "good", "y".repeat(1001))).rejects.toThrow("at most 1,000 characters");
    expect(api.calls).toHaveLength(1);

    // exactly 1,000 is allowed, and a close with no note sends none (the API then keeps the note the hand-out had)
    await issueInventoryItem({ ...base, note: "z".repeat(1000) });
    await closeInventoryIssue(ISS1, "returned", "good", "");
    expect(api.calls[2]?.body).toMatchObject({ status: "returned", note: null });
  });
});

describe("issueInventoryToClass and fetchInventoryPeople on API", () => {
  it("issues one copy only to active learners in the class who do not already hold one", async () => {
    boot({
      [`GET ${P}/inventory/items/${I1}`]: { body: { item: apiItem({ quantity: 5 }) } },
      [`GET ${P}/class-memberships`]: list("memberships", [
        { id: "m1", tenantId: T, learner_id: S1, class_id: C1, active: true },
        { id: "m2", tenantId: T, learner_id: S2, class_id: C1, active: true },
      ]),
      [`GET ${P}/learners`]: list("learners", [apiLearner({ id: S1 }), apiLearner({ id: S2, admission_no: "ADM-1002", full_name: "Brian Kamau" })]),
      [`GET ${P}/inventory/issues`]: list("issues", [apiIssue({ item_id: I1, learner_id: S1, quantity: 1 })]),
      [`POST ${P}/inventory/issues`]: { status: 201, body: { issue: apiIssue({ id: ISS2, learner_id: S2, quantity: 1 }) } },
    });

    const count = await issueInventoryToClass(I1, C1, "2026-12-31");
    expect(count).toBe(1);
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ item_id: I1, learner_id: S2, holder_user_id: null, quantity: 1, due_on: "2026-12-31" });
  });

  it("refuses before issuing any copy when available stock is too low", async () => {
    boot({
      [`GET ${P}/inventory/items/${I1}`]: { body: { item: apiItem({ quantity: 1 }) } },
      [`GET ${P}/class-memberships`]: list("memberships", [
        { id: "m1", tenantId: T, learner_id: S1, class_id: C1, active: true },
        { id: "m2", tenantId: T, learner_id: S2, class_id: C1, active: true },
      ]),
      [`GET ${P}/learners`]: list("learners", [apiLearner({ id: S1 }), apiLearner({ id: S2 })]),
      [`GET ${P}/inventory/issues`]: list("issues", []),
    });

    await expect(issueInventoryToClass(I1, C1, null)).rejects.toThrow("Not enough copies on the shelf");
    expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("reports how many learners were issued when one class-issue call fails", async () => {
    let posts = 0;
    boot({
      [`GET ${P}/inventory/items/${I1}`]: { body: { item: apiItem({ quantity: 5 }) } },
      [`GET ${P}/class-memberships`]: list("memberships", [
        { id: "m1", tenantId: T, learner_id: S1, class_id: C1, active: true },
        { id: "m2", tenantId: T, learner_id: S2, class_id: C1, active: true },
      ]),
      [`GET ${P}/learners`]: list("learners", [apiLearner({ id: S1 }), apiLearner({ id: S2 })]),
      [`GET ${P}/inventory/issues`]: list("issues", []),
      [`POST ${P}/inventory/issues`]: () => {
        posts += 1;
        return posts === 1
          ? { status: 201, body: { issue: apiIssue({ id: ISS1, learner_id: S1, quantity: 1 }) } }
          : refused("validation_error", 400, "Not enough copies available");
      },
    });

    await expect(issueInventoryToClass(I1, C1, null)).rejects.toThrow("Issued to 1 of 2 learners before failing: Not enough copies available");
  });

  it("loads learners, user-linked staff only, and current-year classes in fetchInventoryPeople", async () => {
    boot({
      [`GET ${P}/learners`]: list("learners", [apiLearner({ id: S1 })]),
      [`GET ${P}/staff`]: list("staff", [
        apiStaff({ userId: U_STAFF, full_name: "David Kamau" }),
        apiStaff({ id: "82222222-2222-4222-8222-222222222222", userId: null, full_name: "Directory Only" }),
      ]),
      [`GET ${P}/academic-years`]: list("academic_years", [apiYear()]),
      [`GET ${P}/classes`]: list("classes", [apiClass()]),
      [`GET ${P}/class-memberships`]: list("memberships", [{ id: "m1", tenantId: T, learner_id: S1, class_id: C1, active: true }]),
    });

    const people = await fetchInventoryPeople(T);
    expect(people.learners).toEqual([{ id: S1, full_name: "Amina Ochieng", admission_no: "ADM-1001", class_id: C1 }]);
    expect(people.staff).toEqual([{ id: U_STAFF, full_name: "David Kamau", role: "teacher", staff_title: "Senior Mathematics Teacher" }]);
    expect(people.classes).toEqual([{ id: C1, name: "Form 1 East" }]);
  });

  it("checks canReadMyItems on Supabase vs API", () => {
    expect(canReadMyItems([], "teacher")).toBe(true);

    initBackend({ kind: "api", apiUrl: BASE });
    expect(canReadMyItems([], "teacher")).toBe(false);
    expect(canReadMyItems(["inventory"], "teacher")).toBe(true);
    expect(canReadMyItems([], "school_admin")).toBe(true);
  });
});
