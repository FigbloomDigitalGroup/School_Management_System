import { describe, expect, it } from "vitest";
import { splitCsvLine, type ApiActivityReport } from "@figbloom/shared";
import {
  REPORT_NOTE, activitiesCsv, activitiesWithNotBilled, cappedNote, hasNotBilledRows, notBilledCsv, notListedNote, plainAmount, reportFileName,
  reportSummary, reportView, statusText, unattributedNote,
} from "./ActivityReportView";

const shillings = (n: number) => n * 100;
const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-KE")}`;
type Row = ApiActivityReport["activities"][number];

const noStatus = { paid: 0, part_paid: 0, unpaid: 0, overdue: 0 };

function row(over: Partial<Row> = {}): Row {
  return {
    activity_id: "a-x", name: "Activity", category: "sport", active: true, archived: false, fee_id: "f1", fee_name: "Activity fee", billable: true, patrons: [],
    members: 0, price_minor: shillings(1_500), price_source: "fee", learners_billed: 0, billed_minor: 0, invoice_status: { ...noStatus },
    members_not_billed_count: 0, members_not_billed: [], ...over,
  };
}

/** Term 1: Karate (own price 2,000, 3 members, 2 billed, one joined late), Ballet (the fee's 1,500), Chess (no fee), Old club (archived, still billed). */
function report(over: Partial<ApiActivityReport> = {}): ApiActivityReport {
  return {
    term_id: "t1", academic_year_id: "y1", not_billed_list_limit: 50,
    activities: [
      row({
        activity_id: "a-karate", name: "Karate", patrons: [{ teacher_user_id: "u2", full_name: "Zuma Mwangi" }, { teacher_user_id: "u1", full_name: "Akinyi Ouma" }], members: 3,
        price_minor: shillings(2_000), price_source: "activity", learners_billed: 2, billed_minor: shillings(4_000), invoice_status: { paid: 1, part_paid: 0, unpaid: 1, overdue: 0 },
        members_not_billed_count: 1,
        members_not_billed: [{ learner_id: "l3", admission_no: "A-103", full_name: 'Otieno, "Jo"', joined_on: "2026-02-20", reason: "joined_after_billing" }],
      }),
      row({ activity_id: "a-ballet", name: "ballet", category: "arts", members: 2, learners_billed: 2, billed_minor: shillings(3_000), invoice_status: { paid: 0, part_paid: 1, unpaid: 0, overdue: 1 } }),
      row({ activity_id: "a-chess", name: "Chess", category: "club", fee_id: null, fee_name: null, billable: false, members: 4, price_minor: null, price_source: null }),
      row({ activity_id: "a-old", name: "Old club", active: false, archived: true, billable: false, members: 0, learners_billed: 1, billed_minor: shillings(1_500), invoice_status: { ...noStatus, paid: 1 } }),
    ],
    unattributed: { lines: 0, learners: 0, billed_minor: 0 },
    ...over,
  };
}

describe("reportView", () => {
  it("lists the activities by name, whatever case, with the server's figures untouched", () => {
    const v = reportView(report());
    expect(v.rows.map((r) => r.name)).toEqual(["ballet", "Chess", "Karate", "Old club"]);
    const karate = v.rows.find((r) => r.name === "Karate")!;
    expect(karate).toMatchObject({
      feeName: "Activity fee", billable: true, kind: "Sport", state: "running", stateLabel: "Running", members: 3, priceMinor: shillings(2_000),
      priceSourceLabel: "The activity's own price", learnersBilled: 2, billedMinor: shillings(4_000), paid: 1, partPaid: 0, unpaid: 1, overdue: 0, billingNote: null,
    });
    expect(karate.patrons).toEqual(["Akinyi Ouma", "Zuma Mwangi"]);
  });

  it("says where a price comes from: the activity, the fee, or nowhere", () => {
    const v = reportView(report());
    expect(v.rows.find((r) => r.name === "ballet")).toMatchObject({ priceMinor: shillings(1_500), priceSourceLabel: "The fee's amount" });
    expect(v.rows.find((r) => r.name === "Chess")).toMatchObject({ priceMinor: null, priceSourceLabel: null });
  });

  it("says why an activity is not billed: no fee, closed, archived", () => {
    const v = reportView(report({ activities: [
      row({ activity_id: "a1", name: "A no fee", fee_id: null, fee_name: null, billable: false }),
      row({ activity_id: "a2", name: "B closed", active: false, billable: false }),
      row({ activity_id: "a3", name: "C archived", active: false, archived: true, billable: false }),
      row({ activity_id: "a4", name: "D billed" }),
    ] }));
    expect(v.rows.map((r) => [r.state, r.billingNote])).toEqual([
      ["running", "Not billed: no fee linked"],
      ["closed", "Closed: members are not expected on invoices"],
      ["archived", "Archived: members are not expected on invoices"],
      ["running", null],
    ]);
  });

  it("names the members not billed with the reason in words", () => {
    const m = reportView(report()).rows.find((r) => r.name === "Karate")!.notBilled;
    expect(m).toEqual([{ learnerId: "l3", admissionNo: "A-103", name: 'Otieno, "Jo"', joinedOn: "2026-02-20", reason: "joined_after_billing", reasonLabel: "Joined after the term was billed" }]);
  });

  it("sums what the activities billed and the members not billed", () => {
    const v = reportView(report());
    expect(v.totalBilledMinor).toBe(shillings(4_000 + 3_000 + 1_500));
    expect(v.notBilledTotal).toBe(1);
    expect(v.empty).toBe(false);
  });

  it("carries the unattributed lines only when there are some", () => {
    expect(reportView(report()).unattributed).toBeNull();
    const v = reportView(report({ unattributed: { lines: 2, learners: 2, billed_minor: shillings(3_000) } }));
    expect(v.unattributed).toEqual({ lines: 2, learners: 2, billedMinor: shillings(3_000) });
  });

  it("is empty with no activities", () => {
    const v = reportView(report({ activities: [] }));
    expect(v).toMatchObject({ empty: true, rows: [], totalBilledMinor: 0, notBilledTotal: 0 });
  });
});

describe("the words", () => {
  it("summarises the term, in the singular and the plural", () => {
    expect(reportSummary(reportView(report()), "Term 1")).toBe("4 activities for Term 1, 2 of them billed.");
    expect(reportSummary(reportView(report({ activities: [row()] })), "Term 2")).toBe("1 activity for Term 2, 1 of them billed.");
    expect(reportSummary(reportView(report({ activities: [] })), "Term 3")).toBe("There are no activities to report on for Term 3. Add an activity, link it to an activity fee and bill the term.");
  });

  it("says in one note that it is what was billed, that a payment settles an invoice, and that a late joiner is not billed automatically", () => {
    expect(REPORT_NOTE).toContain("what was billed, not what was paid");
    expect(REPORT_NOTE).toContain("a payment settles an invoice, not a single fee line");
    expect(REPORT_NOTE).toContain("joins an activity after the term was billed is not billed automatically");
    expect(REPORT_NOTE).toContain("add a charge");
  });

  it("explains unattributed lines with their number and amount, and says nothing when there are none", () => {
    expect(unattributedNote(reportView(report()), money)).toBeNull();
    const v = reportView(report({ unattributed: { lines: 3, learners: 2, billed_minor: shillings(4_500) } }));
    expect(unattributedNote(v, money)).toBe(
      "Some billed lines could not be matched to an activity, for example after a rename or a move to another fee: 3 lines for 2 learners, KSh 4,500. They are not in the rows below.",
    );
    const one = reportView(report({ unattributed: { lines: 1, learners: 1, billed_minor: shillings(1_500) } }));
    expect(unattributedNote(one, money)).toContain("1 line for 1 learner,");
  });

  it("reads the status counts as one phrase", () => {
    expect(statusText({ paid: 3, partPaid: 1, unpaid: 2, overdue: 0 })).toBe("3 paid, 1 part paid, 2 unpaid, 0 overdue");
  });
});

describe("a list that is cut", () => {
  const capped = () => reportView(report({
    not_billed_list_limit: 2,
    activities: [row({
      activity_id: "a1", name: "Karate", members: 30, members_not_billed_count: 25,
      members_not_billed: [
        { learner_id: "l1", admission_no: "A1", full_name: "Amina", joined_on: "2026-02-01", reason: "no_invoice" },
        { learner_id: "l2", admission_no: "A2", full_name: "Brian", joined_on: "2026-02-02", reason: "not_on_invoice" },
      ],
    }), row({ activity_id: "a2", name: "Ballet", members_not_billed_count: 0 })],
  }));

  it("keeps the full count and says how many names are not listed", () => {
    const v = capped();
    const karate = v.rows.find((r) => r.name === "Karate")!;
    expect(karate).toMatchObject({ notBilledCount: 25, notBilledUnlisted: 23 });
    expect(notListedNote(karate)).toBe("and 23 more not listed");
    expect(notListedNote(v.rows.find((r) => r.name === "Ballet")!)).toBeNull();
    expect(v.notBilledTotal).toBe(25);
  });

  it("says once that the names are cut and the counts are whole", () => {
    expect(cappedNote(capped())).toBe(
      "The report names at most 2 members not billed for each activity. The counts are complete, and so is the activities file; the members file has the names listed.",
    );
    expect(cappedNote(reportView(report()))).toBeNull();
  });

  it("lists only the activities that have members not billed", () => {
    expect(activitiesWithNotBilled(capped()).map((r) => r.name)).toEqual(["Karate"]);
    expect(activitiesWithNotBilled(reportView(report())).map((r) => r.name)).toEqual(["Karate"]);
  });
});

describe("plainAmount", () => {
  it("writes whole shillings with no separator, and cents only when there are some", () => {
    expect(plainAmount(shillings(1_500))).toBe("1500");
    expect(plainAmount(0)).toBe("0");
    expect(plainAmount(150_050)).toBe("1500.50");
  });
});

const BOM = String.fromCharCode(0xfeff);

describe("activitiesCsv", () => {
  it("starts with a UTF-8 byte order mark and uses CRLF line ends, like the other spreadsheet exports", () => {
    const text = activitiesCsv(reportView(report()), "KSh");
    expect(text.startsWith(BOM)).toBe(true);
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text.split("\r\n")).toHaveLength(4 + 2);
  });

  it("writes one row per activity with the money in whole shillings and the currency in the headings", () => {
    const lines = activitiesCsv(reportView(report()), "KSh").slice(1).split("\r\n");
    expect(splitCsvLine(lines[0]!)).toEqual([
      "Activity", "Kind", "Status", "Fee", "Price (KSh)", "Price from", "Patrons", "Members", "Learners billed", "Billed (KSh)", "Paid", "Part paid", "Unpaid", "Overdue", "Members not billed",
    ]);
    // Karate (third by name: ballet, Chess, Karate, Old club)
    expect(splitCsvLine(lines[3]!)).toEqual(["Karate", "Sport", "Running", "Activity fee", "2000", "The activity's own price", "Akinyi Ouma; Zuma Mwangi", "3", "2", "4000", "1", "0", "1", "0", "1"]);
    // Chess has no fee and no price
    expect(splitCsvLine(lines[2]!)).toEqual(["Chess", "Club or society", "Running", "", "", "", "", "4", "0", "0", "0", "0", "0", "0", "0"]);
  });

  it("quotes a field with a comma or a quote and doubles the quotes", () => {
    const v = reportView(report({ activities: [row({ activity_id: "a1", name: 'Music, "Choir" and drama', patrons: [{ teacher_user_id: "u1", full_name: "Mwangi, Jane" }] })] }));
    const line = activitiesCsv(v, "KSh").slice(1).split("\r\n")[1]!;
    expect(line.startsWith('"Music, ""Choir"" and drama",')).toBe(true);
    expect(line).toContain('"Mwangi, Jane"');
    expect(splitCsvLine(line)[0]).toBe('Music, "Choir" and drama');
  });

  it("keeps a name that starts like a formula from running in a spreadsheet", () => {
    const v = reportView(report({ activities: [row({ activity_id: "a1", name: "=HYPERLINK(1)" })] }));
    const line = activitiesCsv(v, "KSh").slice(1).split("\r\n")[1]!;
    expect(splitCsvLine(line)[0]).toBe("'=HYPERLINK(1)");
  });

  it("is a header alone for a school with no activities", () => {
    expect(activitiesCsv(reportView(report({ activities: [] })), "KSh").slice(1).split("\r\n")).toHaveLength(2);
  });
});

describe("notBilledCsv", () => {
  it("writes one row per member named, with the activity, the date and the reason in words", () => {
    const text = notBilledCsv(reportView(report()));
    expect(text.startsWith(BOM)).toBe(true);
    const lines = text.slice(1).split("\r\n");
    expect(lines).toHaveLength(3);
    expect(splitCsvLine(lines[0]!)).toEqual(["Activity", "Admission no", "Learner", "Joined on", "Reason"]);
    expect(splitCsvLine(lines[1]!)).toEqual(["Karate", "A-103", 'Otieno, "Jo"', "2026-02-20", "Joined after the term was billed"]);
  });

  it("says whether there is anything to download", () => {
    expect(hasNotBilledRows(reportView(report()))).toBe(true);
    expect(hasNotBilledRows(reportView(report({ activities: [row()] })))).toBe(false);
  });
});

describe("reportFileName", () => {
  it("names the two files after the year and the term", () => {
    expect(reportFileName("activities", "2026", "Term 1")).toBe("activities-2026-term-1.csv");
    expect(reportFileName("members-not-billed", "2026/2027", "Term 2 (short)")).toBe("activities-members-not-billed-2026-2027-term-2-short.csv");
  });
});
