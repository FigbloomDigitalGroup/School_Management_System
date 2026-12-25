import { describe, expect, it } from "vitest";
import { EXPENSE_RECEIPTS_MAX, type ApiExpenseReceipt } from "@figbloom/shared";
import { RECEIPT_TYPES, addReceipts, notSentWords, receiptCount, receiptLine, receiptType, removeQuestion, sendReceipts, type ChosenFile } from "./ExpenseReceiptsView";

const MB = 1024 * 1024;
const file = (name: string, over: Partial<ChosenFile> = {}): ChosenFile => ({ name, size: 200_000, type: "image/jpeg", lastModified: 1, ...over });
const names = (files: readonly { name: string }[]) => files.map((f) => f.name);

describe("choosing receipts", () => {
  it("offers photos and PDFs by their exact kinds, so an iPhone hands over a JPEG", () => {
    expect(RECEIPT_TYPES.split(",").sort()).toEqual(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
  });

  it("goes by the file's name when the browser does not say what it is", () => {
    expect(receiptType({ name: "till slip.PDF", type: "" })).toBe("application/pdf");
    expect(receiptType({ name: "slip.jpg", type: "image/jpeg" })).toBe("image/jpeg");
    expect(addReceipts([], [file("till slip.PDF", { type: "" })], 0).problem).toBeNull();
  });

  it("puts what is chosen with what is waiting, and the same file only once", () => {
    const first = addReceipts([], [file("a.jpg"), file("b.pdf", { type: "application/pdf" })], 0);
    expect([names(first.waiting), first.problem]).toEqual([["a.jpg", "b.pdf"], null]);
    // the same file again, and another one of the same name
    const more = addReceipts(first.waiting, [file("a.jpg"), file("a.jpg", { lastModified: 2 })], 0);
    expect([names(more.waiting), more.problem]).toEqual([["a.jpg", "b.pdf", "a.jpg"], null]);
  });

  it("leaves out what is not a photo or a PDF, what is too big and what is empty, says which, and takes the rest", () => {
    const r = addReceipts([], [file("list.xlsx", { type: "application/vnd.ms-excel" }), file("photo.heic", { type: "image/heic" }), file("scan.pdf", { type: "application/pdf", size: 11 * MB }), file("nothing.jpg", { size: 0 }), file("good.jpg")], 0);
    expect(names(r.waiting)).toEqual(["good.jpg"]);
    expect(r.problem).toBe(
      '"list.xlsx" was left out. That kind of file can\'t be sent here. Choose a photo or a PDF. '
      + '"photo.heic" was left out. That kind of file can\'t be sent here. Choose a photo or a PDF. '
      + '"scan.pdf" was left out. That file is 11 MB and the most that can be sent here is 10 MB. Choose a smaller one (a photo taken from further away is smaller). '
      + '"nothing.jpg" was left out. That file is empty.',
    );
  });

  it("stops at five, counting the receipts the expense already has", () => {
    const chosen = [1, 2, 3, 4].map((n) => file(`${n}.jpg`));
    const r = addReceipts([], chosen, 3);
    expect([names(r.waiting), r.problem]).toEqual([["1.jpg", "2.jpg"], "An expense keeps at most 5 receipts: 2 files were left out."]);
    expect(addReceipts(r.waiting, [file("9.jpg")], 3).problem).toBe("An expense keeps at most 5 receipts: 1 file was left out.");
    expect(names(addReceipts([], [...chosen, file("5.jpg")], 0).waiting)).toHaveLength(EXPENSE_RECEIPTS_MAX);
  });
});

describe("a receipt in words", () => {
  const receipt: ApiExpenseReceipt = { id: "r1", file_name: "slip.jpg", content_type: "image/jpeg", byte_size: 1_258_291, added_at: "2026-12-12T11:05:00Z", added_by_name: "Bea Bursar" };

  it("says what it is, how big, who added it and when, by the school's clock", () => {
    expect(receiptLine(receipt, "Africa/Nairobi")).toBe("Photo · 1.2 MB · Added by Bea Bursar on 12 Dec 2026, 14:05");
    expect(receiptLine({ ...receipt, content_type: "application/pdf", added_by_name: null }, "Africa/Nairobi")).toBe("PDF · 1.2 MB · Added on 12 Dec 2026, 14:05");
  });

  it("asks before one is removed, by its name, and says that the file is gone and the expense is not", () => {
    expect(removeQuestion("slip.jpg")).toEqual({ title: 'Remove "slip.jpg"?', body: "The file is deleted for good. The expense itself stays as it is.", confirmLabel: "Remove", danger: true });
  });

  it("counts them", () => {
    expect([receiptCount(1), receiptCount(3)]).toEqual(["1 receipt", "3 receipts"]);
  });
});

describe("sending receipts", () => {
  const files = ["a.jpg", "b.jpg", "c.jpg"].map((n) => file(n));

  it("sends them one after the other, and one that fails does not keep the others from going", async () => {
    const going: string[] = [];
    let running = 0;
    const left = await sendReceipts(files, async (f, nth) => {
      running += 1;
      expect(running, "one at a time").toBe(1);
      await Promise.resolve();
      going.push(`${nth} ${f.name}`);
      running -= 1;
      if (f.name === "b.jpg") throw new Error("The file did not go up. Check your connection and try again.");
    }, () => false);
    expect(going).toEqual(["1 a.jpg", "2 b.jpg", "3 c.jpg"]);
    expect(left).toEqual([{ file: files[1], why: "The file did not go up. Check your connection and try again." }]);
  });

  it("sends nothing more once it is stopped, and the one on its way counts as not sent", async () => {
    let stopped = false;
    const going: string[] = [];
    const left = await sendReceipts(files, async (f) => {
      going.push(f.name);
      if (f.name === "b.jpg") { stopped = true; throw new Error("The upload was cancelled."); }
    }, () => stopped);
    expect(going).toEqual(["a.jpg", "b.jpg"]);
    expect(left.map((l) => [l.file.name, l.why])).toEqual([["b.jpg", "You stopped it."], ["c.jpg", "You stopped it."]]);
  });

  it("says first that the expense is saved, then which receipt is not and how to send it again", () => {
    const why = "The file did not go up. Check your connection and try again.";
    expect(notSentWords([{ file: file("slip.jpg"), why }])).toBe(`The expense is saved, but the receipt "slip.jpg" was not added. ${why} Save changes sends it again.`);
    expect(notSentWords([{ file: file("a.jpg"), why }, { file: file("b.jpg"), why: "Other" }])).toBe(`The expense is saved, but 2 receipts were not added. ${why} Save changes sends them again.`);
    // the API's own sentence, which has no full stop
    expect(notSentWords([{ file: file("slip.jpg"), why: "An expense keeps at most 5 receipts: remove one first" }])).toContain("not added. An expense keeps at most 5 receipts: remove one first. Save changes");
  });

  it("does not offer to send again when someone cancelled the expense meanwhile", () => {
    expect(notSentWords([{ file: file("slip.jpg"), why: "This expense was cancelled: its receipts can no longer be changed" }]))
      .toBe('The expense is saved, but the receipt "slip.jpg" was not added. This expense was cancelled: its receipts can no longer be changed.');
  });
});
