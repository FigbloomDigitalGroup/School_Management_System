import { describe, expect, it } from "vitest";
import { feeCardWording } from "./feeCardWording";

const KE = "KE";

describe("the parent's fee card wording", () => {
  it("says the school has not billed when nothing is billed, not that all KSh 0 is paid", () => {
    const w = feeCardWording({ billed: 0, balance: 0, credit: 0 }, KE);
    expect(w.headline).toBe("Not billed yet");
    expect(w.detail).toBe("The school has not sent a fee bill for this term yet. It will show here once it does.");
    expect(w.tone).toBe("pending");
    expect(`${w.headline} ${w.detail}`).not.toMatch(/Cleared|paid|KSh 0/);
  });

  it("still says Cleared, with the total, for a billed invoice that is paid up", () => {
    const w = feeCardWording({ billed: 4_550_000, balance: 0, credit: 0 }, KE);
    expect(w).toEqual({ headline: "Cleared", detail: "All KSh 45,500 paid. Nothing due until the next term.", tone: "settled" });
  });

  it("still shows what is owed out of what was billed", () => {
    const w = feeCardWording({ billed: 4_550_000, balance: 3_550_000, credit: 0 }, KE);
    expect(w).toEqual({
      headline: "KSh 35,500", detail: "Of KSh 45,500 billed. Part payment is fine — many families pay across the term.", tone: "owing",
    });
  });

  it("shows the credit, with its amount, when the child has paid more than was billed", () => {
    const w = feeCardWording({ billed: 4_550_000, balance: 0, credit: 50_000 }, KE);
    expect(w.headline).toBe("KSh 500 credit");
    expect(w.detail).toBe("You have paid KSh 500 more than was billed this term. Ask the school office how the credit will be used.");
    expect(w.tone).toBe("settled");
    expect(`${w.headline} ${w.detail}`).not.toMatch(/Cleared/);
  });

  it("shows a credit even when the bill was cancelled down to nothing after a payment", () => {
    expect(feeCardWording({ billed: 0, balance: 0, credit: 120_000 }, KE).headline).toBe("KSh 1,200 credit");
  });

  it("keeps cents a parent could be owed or hold in credit", () => {
    expect(feeCardWording({ billed: 100_050, balance: 50, credit: 0 }, KE).headline).toBe("KSh 0.50");
    expect(feeCardWording({ billed: 100_000, balance: 0, credit: 1_050 }, KE).headline).toBe("KSh 10.50 credit");
  });

  it("treats a missing credit as none", () => {
    expect(feeCardWording({ billed: 100_000, balance: 0 }, KE).headline).toBe("Cleared");
  });
});
