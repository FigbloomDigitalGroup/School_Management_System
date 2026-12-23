import { describe, expect, it } from "vitest";
import type { ApiUniformOrder } from "@figbloom/shared";
import {
  ORDERS_NOTE, ORDER_MAX_QUANTITY, billedMessage, cancelledMessage, draftChanged, draftFromOrders, groupStatus, groupSummary, orderGroups, orderHint, saveLabel, savedMessage,
} from "./UniformOrdersView";

const money = (cents: number) => `KSh ${(cents / 100).toLocaleString("en-KE")}`;

function order(over: Partial<ApiUniformOrder> = {}): ApiUniformOrder {
  return {
    id: "o1", learner_id: "l1", admission_no: "ADM-1", learner_name: "Amina Otieno", class_name: "Grade 3", uniform_item_id: "suit", item_name: "Track suit", size_label: "32-34",
    quantity: 1, unit_minor: 280_000, total_minor: 280_000, item_active: true, status: "waiting", created_at: "2026-05-02T08:00:00Z", billed_at: null, sale_id: null,
    cancelled_at: null, invoiced_this_term: false, ...over,
  };
}
const SUIT = order();
const SHIRT = order({ id: "o2", uniform_item_id: "shirt", item_name: "Shirt", size_label: null, quantity: 2, unit_minor: 50_000, total_minor: 100_000 });
const ZAWADI = order({ id: "o3", learner_id: "l2", admission_no: "ADM-2", learner_name: "Zawadi Mwangi", class_name: null, uniform_item_id: "shirt", item_name: "Shirt", size_label: null, invoiced_this_term: true });

describe("the words", () => {
  it("say an order is billed once, when, and at which prices", () => {
    expect(ORDERS_NOTE).toContain("added to their invoice once");
    expect(ORDERS_NOTE).toContain("next Bill term run");
    expect(ORDERS_NOTE).toContain("already has an invoice this term");
    expect(ORDERS_NOTE).toContain("Prices come from Uniform prices at the time it is billed");
  });

  it("limit one item to the same quantity the sale screen allows", () => {
    expect(ORDER_MAX_QUANTITY).toBe(20);
  });
});

describe("orderGroups", () => {
  it("groups the waiting orders by learner, learners by name and items by name and size, with the total at today's prices", () => {
    const groups = orderGroups([ZAWADI, SUIT, SHIRT]);
    expect(groups.map((g) => g.name)).toEqual(["Amina Otieno", "Zawadi Mwangi"]);
    expect(groups[0]).toMatchObject({ learnerId: "l1", admissionNo: "ADM-1", className: "Grade 3", totalMinor: 380_000, invoicedThisTerm: false, hasSwitchedOff: false });
    expect(groups[0]!.orders.map((o) => o.id)).toEqual(["o2", "o1"]);
    expect(groups[1]).toMatchObject({ learnerId: "l2", className: null, totalMinor: ZAWADI.total_minor, invoicedThisTerm: true });
  });

  it("leaves out billed and cancelled orders, and a learner with only those has no group", () => {
    const billed = order({ id: "b", learner_id: "l9", status: "billed", billed_at: "2026-05-03T08:00:00Z", sale_id: "s1" });
    const cancelled = order({ id: "c", learner_id: "l8", status: "cancelled", cancelled_at: "2026-05-03T08:00:00Z" });
    expect(orderGroups([billed, cancelled])).toEqual([]);
    expect(orderGroups([billed, SUIT, cancelled]).map((g) => g.learnerId)).toEqual(["l1"]);
  });

  it("marks a learner whose list holds a switched-off item", () => {
    const [g] = orderGroups([SUIT, order({ id: "o9", uniform_item_id: "beret", item_name: "Beret", size_label: null, item_active: false })]);
    expect(g!.hasSwitchedOff).toBe(true);
  });

  it("orders two learners with the same name by admission number, numerically", () => {
    const a = order({ id: "a", learner_id: "la", admission_no: "ADM-10", learner_name: "Same Name" });
    const b = order({ id: "b", learner_id: "lb", admission_no: "ADM-9", learner_name: "Same Name" });
    expect(orderGroups([a, b]).map((g) => g.admissionNo)).toEqual(["ADM-9", "ADM-10"]);
  });

  it("does not change the list it is given", () => {
    const list = [SHIRT, SUIT];
    orderGroups(list);
    expect(list.map((o) => o.id)).toEqual(["o2", "o1"]);
  });
});

describe("groupSummary and groupStatus", () => {
  it("lists each item with its size and quantity", () => {
    const [g] = orderGroups([SUIT, SHIRT]);
    expect(groupSummary(g!)).toBe("Shirt × 2, Track suit (32-34) × 1");
  });

  it("says when the order is billed: with the run, or by Add to invoice now when the learner is already invoiced", () => {
    expect(groupStatus({ invoicedThisTerm: false, hasSwitchedOff: false })).toBe("Billed with the next Bill term run.");
    expect(groupStatus({ invoicedThisTerm: true, hasSwitchedOff: false })).toBe("Already invoiced this term: add it to the invoice now.");
  });

  it("puts a switched-off item before everything else, since it stops the term from being billed", () => {
    expect(groupStatus({ invoicedThisTerm: false, hasSwitchedOff: true })).toBe("An item is switched off. Change the order, or the term cannot be billed.");
    expect(groupStatus({ invoicedThisTerm: true, hasSwitchedOff: true })).toMatch(/switched off/);
  });
});

describe("the picker's draft", () => {
  const orders = [SUIT, SHIRT, ZAWADI, order({ id: "x", status: "cancelled", uniform_item_id: "beret", cancelled_at: "2026-05-03T08:00:00Z" })];

  it("starts from the learner's waiting orders only", () => {
    expect([...draftFromOrders(orders, "l1")]).toEqual([["suit", 1], ["shirt", 2]]);
    expect([...draftFromOrders(orders, "l2")]).toEqual([["shirt", 1]]);
    expect(draftFromOrders(orders, "nobody").size).toBe(0);
  });

  it("is unchanged when it holds exactly what is saved, in any order", () => {
    expect(draftChanged(new Map([["shirt", 2], ["suit", 1]]), orders, "l1")).toBe(false);
    expect(draftChanged(new Map(), orders, "nobody")).toBe(false);
  });

  it("is changed by a different quantity, an added item or a removed item", () => {
    expect(draftChanged(new Map([["suit", 1], ["shirt", 3]]), orders, "l1")).toBe(true);
    expect(draftChanged(new Map([["suit", 1], ["shirt", 2], ["tie", 1]]), orders, "l1")).toBe(true);
    expect(draftChanged(new Map([["suit", 1]]), orders, "l1")).toBe(true);
    expect(draftChanged(new Map([["suit", 1], ["tie", 2]]), orders, "l1")).toBe(true);
  });

  it("labels the save button by what it would do", () => {
    expect(saveLabel(new Map([["suit", 1], ["shirt", 2]]), orders, "l1", false)).toBe("Nothing changed");
    expect(saveLabel(new Map([["suit", 2]]), orders, "l1", false)).toBe("Save uniform order");
    expect(saveLabel(new Map(), orders, "l1", false)).toBe("Clear this learner's uniform");
    expect(saveLabel(new Map(), orders, "nobody", false)).toBe("Nothing changed");
    expect(saveLabel(new Map([["suit", 2]]), orders, "l1", true)).toBe("Saving…");
  });
});

describe("the sentences after an action", () => {
  it("says what was saved and when it is billed", () => {
    expect(savedMessage("Amina", 2, 380_000, false, money)).toBe("Saved for Amina: 2 items, KSh 3,800 at today's prices. It is billed with the next Bill term run.");
    expect(savedMessage("Amina", 1, 280_000, true, money)).toBe("Saved for Amina: 1 item, KSh 2,800 at today's prices. They already have an invoice this term, so use Add to invoice now to bill it.");
  });

  it("says when the learner's list was cleared", () => {
    expect(savedMessage("Amina", 0, 0, false, money)).toBe("Amina has no uniform waiting to be billed.");
  });

  it("says what was added to the invoice and what the invoice now totals", () => {
    expect(billedMessage("Amina", 1, 1_880_000, money)).toBe("Added 1 uniform item to Amina's invoice. The invoice is now KSh 18,800.");
    expect(billedMessage("Amina", 3, 1_880_000, money)).toBe("Added 3 uniform items to Amina's invoice. The invoice is now KSh 18,800.");
  });

  it("says which order was cancelled", () => {
    expect(cancelledMessage("Track suit (32-34)", "Amina")).toBe("Track suit (32-34) is no longer on order for Amina.");
  });
});

describe("orderHint", () => {
  it("points a learner with no invoice to Bill learners, which bills the order too", () => {
    expect(orderHint("Bill the term for this learner first")).toMatch(/Bill learners at the top of the Fees page/);
    expect(orderHint("Bill the term for this learner first")).toMatch(/does not need saving again/);
  });

  it("points a switched-off item to the order or the price list", () => {
    expect(orderHint("Beret is no longer on the price list")).toMatch(/switch the item back on under Uniform prices/);
  });

  it("points an item that does not fit the year group to another item", () => {
    expect(orderHint("Blazer is only sold to Grade 7 to Grade 9")).toMatch(/sold to this learner's year group/);
    expect(orderHint("Blazer is not sold to Grade 3")).toMatch(/sold to this learner's year group/);
  });

  it("has no hint for a refusal it does not know", () => {
    expect(orderHint("Something else went wrong")).toBeNull();
    expect(orderHint("")).toBeNull();
  });
});
