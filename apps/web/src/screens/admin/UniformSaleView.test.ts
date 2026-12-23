import { describe, expect, it } from "vitest";
import type { ApiUniformItem, ApiUniformSale } from "@figbloom/shared";
import {
  EMPTY_DRAFT, bumped, draftLines, draftSummary, keyForSale, learnerItemsNote, lineCount, lineTotal, liveSalesTotal, noItemsText, quantityFrom, refusalHint,
  saleFingerprint, saleRequestLines, saleRows, salesSummary, sellLabel, soldMessage, voidedMessage, withQuantity,
} from "./UniformSaleView";

const money = (cents: number) => `KSh ${(cents / 100).toLocaleString("en-KE")}`;

function item(id: string, name: string, size: string | null, shillings: number, active = true): ApiUniformItem {
  return {
    id, name, size_label: size, price_minor: shillings * 100, applies_to: "all", form_level: null, active,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  };
}
const SUIT = item("suit", "Track suit", "32-34", 2800);
const JACKET = item("jacket", "Fleece jacket", null, 2000);
const OLD = item("old", "Beret", null, 300, false);
const items = [JACKET, SUIT, OLD];

function sale(over: Partial<ApiUniformSale> = {}): ApiUniformSale {
  return {
    id: "s1", batch_id: "b1", learner_id: "l1", admission_no: "ADM-1", learner_name: "Amina", invoice_id: "inv", term_id: "t", uniform_item_id: "suit",
    item_name: "Track suit", size_label: "32-34", quantity: 1, unit_minor: 280_000, total_minor: 280_000, charge_id: "c1", sold_by: "u", created_at: "2026-05-02T08:00:00Z",
    voided_at: null, void_reason: null, ...over,
  };
}

describe("quantities", () => {
  it("are whole numbers from 1 to 20; blank, zero, negative or text is none", () => {
    expect([quantityFrom(""), quantityFrom("  "), quantityFrom("0"), quantityFrom("-3"), quantityFrom("abc"), quantityFrom("NaN")]).toEqual([0, 0, 0, 0, 0, 0]);
    expect([quantityFrom("1"), quantityFrom(" 3 "), quantityFrom("2.9"), quantityFrom("20"), quantityFrom("21"), quantityFrom("500")]).toEqual([1, 3, 2, 20, 20, 20]);
  });

  it("are kept per item, and a quantity of none takes the item out", () => {
    let d = withQuantity(EMPTY_DRAFT, "suit", "2");
    d = withQuantity(d, "jacket", "1");
    expect([...d]).toEqual([["suit", 2], ["jacket", 1]]);
    d = withQuantity(d, "suit", "0");
    expect([...d]).toEqual([["jacket", 1]]);
    expect(EMPTY_DRAFT.size).toBe(0);
  });

  it("go up and down by one, never below none or above 20", () => {
    let d = bumped(EMPTY_DRAFT, "suit", 1);
    d = bumped(d, "suit", 1);
    expect(d.get("suit")).toBe(2);
    d = bumped(bumped(d, "suit", -1), "suit", -1);
    expect(d.has("suit")).toBe(false);
    expect(bumped(EMPTY_DRAFT, "suit", -1).size).toBe(0);
    expect(bumped(new Map([["suit", 20]]), "suit", 1).get("suit")).toBe(20);
  });
});

describe("what the draft sells", () => {
  it("is each picked item that is still on sale, in the order of the list, at the list's price times the quantity", () => {
    const draft = new Map([["suit", 2], ["jacket", 1], ["old", 1], ["gone", 4]]);
    const lines = draftLines(draft, items);
    expect(lines.map((l) => [l.item.id, l.quantity, l.totalMinor])).toEqual([["jacket", 1, 200_000], ["suit", 2, 560_000]]);
    expect(lineCount(lines)).toBe(3);
    expect(lineTotal(lines)).toBe(760_000);
  });

  it("says what will go on the invoice, and sends item and quantity only", () => {
    const lines = draftLines(new Map([["suit", 2], ["jacket", 1]]), items);
    expect(sellLabel(lines, money)).toBe("Add KSh 7,600 to the invoice");
    expect(draftSummary(lines, money)).toBe("3 items, KSh 7,600");
    expect(saleRequestLines(lines)).toEqual([{ uniformItemId: "jacket", quantity: 1 }, { uniformItemId: "suit", quantity: 2 }]);
    expect(sellLabel([], money)).toBe("Choose items to sell");
    expect(draftSummary([], money)).toBe("Nothing chosen yet.");
    expect(draftSummary(draftLines(new Map([["jacket", 1]]), items), money)).toBe("1 item, KSh 2,000");
  });
});

describe("retrying a sale", () => {
  const lines = draftLines(new Map([["suit", 2], ["jacket", 1]]), items);
  let made = 0;
  const makeKey = () => `key-${++made}`;

  it("recognises the same sale whatever order the lines are in, and a different learner or quantity as another", () => {
    expect(saleFingerprint("l1", lines)).toBe(saleFingerprint("l1", [...lines].reverse()));
    expect(saleFingerprint("l1", lines)).not.toBe(saleFingerprint("l2", lines));
    expect(saleFingerprint("l1", lines)).not.toBe(saleFingerprint("l1", draftLines(new Map([["suit", 3], ["jacket", 1]]), items)));
  });

  it("keeps the key while nothing changed, so a double click cannot sell twice, and makes a new one when the sale changes", () => {
    const first = keyForSale(null, saleFingerprint("l1", lines), makeKey);
    const again = keyForSale(first, saleFingerprint("l1", [...lines].reverse()), makeKey);
    expect(again).toBe(first);
    const changed = keyForSale(first, saleFingerprint("l1", lines.slice(0, 1)), makeKey);
    expect(changed.key).not.toBe(first.key);
    expect(changed.fingerprint).toBe(saleFingerprint("l1", lines.slice(0, 1)));
  });
});

describe("what a refusal asks the office to do", () => {
  it("sends the office to Bill learners when the term has not been billed for the learner", () => {
    expect(refusalHint("Bill the term for this learner first. Uniform is added to the learner's invoice for the current term, and this learner has none yet.")).toContain("Bill learners");
  });

  it("says to pick again when an item was taken off the list, and has nothing to add otherwise", () => {
    expect(refusalHint("Track suit (32-34) is no longer on the price list. Refresh the price list and choose again.")).toContain("Pick the item again");
    expect(refusalHint("Track suit is only sold to form level 5")).toBeNull();
    expect(refusalHint("The family has already paid past what would remain on the invoice, so this sale can't be cancelled.")).toBeNull();
  });
});

describe("the learner's sales", () => {
  const rows = saleRows([
    sale({ id: "a" }),
    sale({ id: "b", item_name: "Fleece jacket", size_label: null, quantity: 2, unit_minor: 200_000, total_minor: 400_000 }),
    sale({ id: "c", voided_at: "2026-05-03T09:00:00Z", void_reason: "Wrong size" }),
  ]);

  it("are shown under the name, size and price they were sold at, and only a live one can be cancelled", () => {
    expect(rows.map((r) => [r.id, r.label, r.quantity, r.totalMinor, r.cancelled, r.canVoid])).toEqual([
      ["a", "Track suit (32-34)", 1, 280_000, false, true],
      ["b", "Fleece jacket", 2, 400_000, false, true],
      ["c", "Track suit (32-34)", 1, 280_000, true, false],
    ]);
    expect(rows[2]!.cancelReason).toBe("Wrong size");
  });

  it("add up to what is on the invoice, leaving out cancelled sales", () => {
    expect(liveSalesTotal(rows)).toBe(680_000);
    expect(salesSummary(rows, money)).toBe("2 sales, KSh 6,800 on the invoice, 1 cancelled.");
    expect(salesSummary(rows.slice(0, 1), money)).toBe("1 sale, KSh 2,800 on the invoice.");
    expect(salesSummary([], money)).toBe("No uniform has been sold to this learner yet.");
  });

  it("are confirmed with where the invoice stands", () => {
    const lines = draftLines(new Map([["suit", 2]]), items);
    expect(soldMessage(lines, 2_210_000, money)).toBe("KSh 5,600 added to the invoice, which now comes to KSh 22,100.");
    expect(voidedMessage("Track suit (32-34)", 1_930_000, money)).toBe("Track suit (32-34) cancelled. The invoice now comes to KSh 19,300.");
  });
});

describe("only the learner's own year group's uniform", () => {
  it("says which items are shown, for a learner in a class and for one without", () => {
    expect(learnerItemsNote("Grade 4 East")).toBe("Only the uniform sold to Grade 4 East's year group and to every learner is shown.");
    expect(learnerItemsNote("—")).toBe("This learner is not in a class this year, so only the uniform sold to every learner is shown.");
    expect(learnerItemsNote("  ")).toMatch(/not in a class this year/);
  });

  it("tells an empty price list from a price list with nothing for this learner", () => {
    expect(noItemsText("Grade 4 East", false)).toMatch(/^Nothing is on the uniform price list yet/);
    expect(noItemsText("Grade 4 East", true)).toBe("None of the uniform on sale is for Grade 4 East's year group or for every learner. Under Uniform prices on the Fees page, set who each item is for.");
    expect(noItemsText("—", true)).toMatch(/not in a class this year/);
  });
});
