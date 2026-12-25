import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EXPENSE_RECEIPTS_MAX, formatMoney, type ApiExpenseCategory, type ApiExpenseReceipt } from "@figbloom/shared";
import { CategoryWindow } from "./ExpenseCategoriesPanel";
import { EntryWindow } from "./ExpensesEntries";
import type { MoneyEntry } from "./ExpensesView";

const FOOD: ApiExpenseCategory = { id: "c1", name: "Food", sort_order: 20, archived_at: null };
const SALARIES: ApiExpenseCategory = { id: "c2", name: "Salaries", sort_order: 10, archived_at: null };
const OLD: ApiExpenseCategory = { id: "c3", name: "Old", sort_order: 30, archived_at: "2026-12-01T00:00:00Z" };
const entry = (o: Partial<MoneyEntry> = {}): MoneyEntry => ({
  id: "e1", day: "2026-12-12", party: "Kimathi Stores", categoryId: "c1", categoryName: "Food", amountCents: 125_050, method: "mpesa", reference: "SLC1ABC234", note: null,
  recordedAt: "2026-12-12T09:05:00Z", recordedBy: "Grace Wanjiku", correctedAt: null, correctedBy: null, cancelledAt: null, cancelledBy: null, cancelReason: null, receipts: [], ...o,
});
const receipt = (o: Partial<ApiExpenseReceipt> = {}): ApiExpenseReceipt => ({
  id: "r1", file_name: "slip.jpg", content_type: "image/jpeg", byte_size: 1_258_291, added_at: "2026-12-12T11:05:00Z", added_by_name: "Bea Bursar", ...o,
});
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const markup = (over: Partial<Parameters<typeof EntryWindow>[0]> = {}) =>
  renderToStaticMarkup(createElement(EntryWindow, {
    kind: "spending", entry: null, tenantId: "t", country: "KE", timeZone: "Africa/Nairobi", today: "2026-12-25", categories: [SALARIES, FOOD, OLD],
    onClose: () => {}, onChanged: () => {}, onRecorded: () => "", ...over,
  }));

describe("the window of an entry", () => {
  it("records an expense: today is filled in, no later day can be picked, and the category and the way it was paid are asked for", () => {
    const out = markup();
    expect(text(out)).toContain("Record expense");
    for (const label of ["Date paid", "Category", "Amount (KSh)", "Who was paid", "How it was paid", "Reference", "Note"]) expect(text(out), label).toContain(label);
    expect(out).toMatch(/type="date"[^>]*max="2026-12-25"[^>]*value="2026-12-25"/);
    expect(out.match(/<option value="" selected="">Choose…<\/option>/g)).toHaveLength(2);
    expect(out).toContain(">Food</option>");
    expect(out).not.toContain("Old"); // archived: it takes no new expense
    expect(text(out)).toContain("Record and add another");
    expect(text(out)).not.toContain("Cancel this expense");
  });

  it("records other income: where it came from, and no category", () => {
    const out = text(markup({ kind: "income", categories: null }));
    for (const label of ["Record other income", "Date received", "Where it came from", "How it was received"]) expect(out, label).toContain(label);
    expect(out).not.toContain("Category");
  });

  it("corrects an entry: it is filled in with what was recorded, shows who recorded it, and can be cancelled", () => {
    const out = markup({ entry: entry() });
    expect(text(out)).toContain(`${formatMoney(125_050, "KE")} to Kimathi Stores`.replace(/\s+/g, " "));
    expect(out).toContain('value="1250.50"');
    expect(out).toContain('value="SLC1ABC234"');
    expect(out).toContain('<option value="c1" selected="">Food</option>');
    expect(text(out)).toContain("M-Pesa code");
    expect(text(out)).toContain("Recorded by Grace Wanjiku on 12 Dec 2026, 12:05");
    expect(text(out)).toContain("Cancel this expense");
    expect(text(out)).toContain("Save changes");
    expect(text(out)).not.toContain("add another");
  });

  it("keeps the archived category of an older expense as its choice", () => {
    expect(markup({ entry: entry({ categoryId: "c3", categoryName: "Old" }) })).toContain('<option value="c3" selected="">Old (archived)</option>');
  });

  it("reminds that salaries are one total with no names", () => {
    expect(text(markup({ entry: entry({ categoryId: "c2", categoryName: "Salaries" }) }))).toContain("One total for the month, with no staff names.");
    expect(text(markup({ entry: entry() }))).not.toContain("no staff names");
  });

  it("only shows a cancelled entry: its reason and who cancelled it, with nothing left to change", () => {
    const out = markup({ entry: entry({ cancelledAt: "2026-12-13T06:00:00Z", cancelledBy: "Peter Otieno", cancelReason: "Recorded twice" }) });
    expect(text(out)).toContain("Recorded twice");
    expect(text(out)).toContain("Cancelled by Peter Otieno on 13 Dec 2026, 09:00");
    expect(out).not.toMatch(/<input|<select|<textarea|<form/);
    expect(text(out)).not.toContain("Save changes");
    expect(text(out)).not.toContain("Cancel this expense");
  });

  it("takes photos and PDFs of the receipt with an expense, new or old, and none with other income", () => {
    for (const over of [{}, { entry: entry() }]) {
      const out = markup(over);
      expect(text(out)).toContain("Add a photo or PDF");
      expect(out).toMatch(/<input type="file"[^>]*accept="image\/jpeg,image\/png,image\/webp,application\/pdf"/);
    }
    expect(markup({ kind: "income", categories: null })).not.toMatch(/type="file"|Receipts/);
  });

  it("lists the receipts of an expense, each to be shown or removed, and takes no more than its limit", () => {
    const out = markup({ entry: entry({ receipts: [receipt(), receipt({ id: "r2", file_name: "page 2.pdf", content_type: "application/pdf" })] }) });
    expect(text(out)).toContain("slip.jpg Photo · 1.2 MB · Added by Bea Bursar on 12 Dec 2026, 14:05");
    for (const label of ["Show slip.jpg", "Remove slip.jpg", "Show page 2.pdf", "Remove page 2.pdf"]) expect(out, label).toContain(`aria-label="${label}"`);
    expect(text(out)).toContain("Add a photo or PDF");
    const full = markup({ entry: entry({ receipts: Array.from({ length: EXPENSE_RECEIPTS_MAX }, (_, i) => receipt({ id: `r${i}` })) }) });
    expect(full).not.toContain('type="file"');
  });

  it("shows the receipts of a cancelled entry, and lets nobody add or remove one", () => {
    const cancelled = { cancelledAt: "2026-12-13T06:00:00Z", cancelledBy: "Peter Otieno", cancelReason: "Recorded twice" };
    const out = markup({ entry: entry({ ...cancelled, receipts: [receipt()] }) });
    expect(out).toContain('aria-label="Show slip.jpg"');
    expect(out).not.toMatch(/<input|Remove|Add a photo/);
    expect(markup({ entry: entry(cancelled) })).not.toContain("Receipts");
  });

  it("says when there is no category to choose, and when the categories did not load", () => {
    expect(text(markup({ categories: [OLD] }))).toContain("No category is in use.");
    const failed = markup({ categories: null, categoriesError: new Error("Can't reach the server") });
    expect(text(failed)).toContain("Can't reach the server");
    expect(text(markup({ categories: null }))).toContain("Loading…");
  });
});

describe("the window of a category", () => {
  const window = (category: ApiExpenseCategory | null) => renderToStaticMarkup(createElement(CategoryWindow, { category, tenantId: "t", onClose: () => {}, onSaved: () => {} }));

  it("adds one, or gives one another name and says what that does to older expenses", () => {
    expect(text(window(null))).toContain("Add a category");
    const rename = window(FOOD);
    expect(text(rename)).toContain("Rename Food");
    expect(rename).toContain('value="Food"');
    expect(text(rename)).toContain("The expenses already under it show the new name too.");
  });
});
