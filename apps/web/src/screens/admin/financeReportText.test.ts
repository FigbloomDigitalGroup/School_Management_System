import { describe, expect, it } from "vitest";
import { addDays, balanceText, compareClassNames, countOf, formatReportDate, paymentReference, readDay, schoolDateOf } from "./financeReportText";

describe("formatReportDate", () => {
  it("writes a day with its year", () => {
    expect(formatReportDate("2026-03-02")).toBe("2 Mar 2026");
    expect(formatReportDate("2026-12-31")).toBe("31 Dec 2026");
  });
  it("takes the day part of a timestamp and leaves anything else as it came", () => {
    expect(formatReportDate("2026-03-02T10:00:00Z")).toBe("2 Mar 2026");
    expect(formatReportDate(null)).toBe("");
    expect(formatReportDate(" soon ")).toBe("soon");
  });
});

describe("schoolDateOf", () => {
  it("gives the day in Nairobi, which is three hours ahead of UTC", () => {
    expect(schoolDateOf("2026-03-02T21:30:00Z")).toBe("2026-03-03");
    expect(schoolDateOf("2026-03-02T20:59:00Z")).toBe("2026-03-02");
  });
  it("is empty for nothing and for a value that is not a moment", () => {
    expect(schoolDateOf(null)).toBe("");
    expect(schoolDateOf("not a date")).toBe("");
  });
});

describe("balanceText", () => {
  it("shows money owed as money and money in the family's favour as a credit", () => {
    expect(balanceText(150_000, "KE")).toBe("KSh 1,500");
    expect(balanceText(0, "KE")).toBe("KSh 0");
    expect(balanceText(-50_000, "KE")).toBe("KSh 500 credit");
  });
});

describe("countOf", () => {
  it("uses the singular for one only", () => {
    expect(countOf(1, "learner")).toBe("1 learner");
    expect(countOf(0, "learner")).toBe("0 learners");
    expect(countOf(1200, "payment")).toBe("1,200 payments");
  });
});

describe("compareClassNames", () => {
  it("reads numbers as numbers and puts no class last", () => {
    const names = ["Grade 10", "No class", "Grade 2", "Form 1 East"];
    expect([...names].sort((a, b) => compareClassNames(a, b, "No class"))).toEqual(["Form 1 East", "Grade 2", "Grade 10", "No class"]);
  });
});

describe("readDay", () => {
  it("accepts a real day only", () => {
    expect(readDay("2026-02-28")).toBe("2026-02-28");
    expect(readDay("2026-02-30")).toBeNull();
    expect(readDay("")).toBeNull();
    expect(readDay("12/03/2026")).toBeNull();
  });
});

describe("addDays", () => {
  it("moves across month and year ends and leap days", () => {
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
  it("leaves something that is not a day as it came", () => {
    expect(addDays("soon", 1)).toBe("soon");
  });
});

describe("paymentReference", () => {
  it("is the receipt code for M-Pesa and the slip or receipt number for the rest", () => {
    expect(paymentReference({ method: "mpesa", reference: "typed", mpesaReceipt: "SFC1" })).toBe("SFC1");
    expect(paymentReference({ method: "mpesa", reference: "typed", mpesaReceipt: null })).toBe("typed");
    expect(paymentReference({ method: "bank", reference: "SLIP 7", mpesaReceipt: null })).toBe("SLIP 7");
    expect(paymentReference({ method: "cash", reference: null, mpesaReceipt: null })).toBe("");
  });
});
