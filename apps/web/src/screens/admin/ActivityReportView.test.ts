import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { splitCsvLine, type ApiActivityReport } from "@figbloom/shared";
import { ActivityRosters, RosterPrintSheet } from "./ActivityRosters";
import {
  ALL_ACTIVITIES, REPORT_NOTE, activitiesCsv, activitiesWithNotBilled, cappedNote, compareParticipants, hasNotBilledRows, hasParticipants, memberCount, notBilledCsv, notListedNote,
  participantBilling, participantsCsv, plainAmount, reportFileName, reportSummary, reportView, rosterFileName, rosterPrintTitle, rosterRows, rosterSummary, statusText,
  unattributedNote, validRosterPick,
} from "./ActivityReportView";

const shillings = (n: number) => n * 100;
const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-KE")}`;
type Row = ApiActivityReport["activities"][number];
type Participant = Row["participants"][number];

const noStatus = { paid: 0, part_paid: 0, unpaid: 0, overdue: 0 };

function row(over: Partial<Row> = {}): Row {
  return {
    activity_id: "a-x", name: "Activity", category: "sport", active: true, archived: false, fee_id: "f1", fee_name: "Activity fee", billable: true, patrons: [],
    members: 0, price_minor: shillings(1_500), price_source: "fee", learners_billed: 0, billed_minor: 0, invoice_status: { ...noStatus },
    members_not_billed_count: 0, members_not_billed: [], participants: [], ...over,
  };
}

function who(id: string, name: string, over: Partial<Participant> = {}): Participant {
  return {
    learner_id: id, admission_no: `A-${id}`, full_name: name, class_name: "Grade 4", role: null, joined_on: "2026-01-12", billed: false, amount_minor: null,
    invoice_status: null, not_billed_reason: null, ...over,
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

// ---------------------------------------------------------------- the rosters

/** Karate: Grade 10 (Zane, role Captain, billed, overdue), Grade 2 (Mia, billed and paid; Abel, late joiner), no class (Noor, billed, part paid). Chess: no fee, two members. Judo: nobody. */
function rosterReport(): ApiActivityReport {
  return report({
    activities: [
      row({
        activity_id: "a-karate", name: "Karate", members: 4, learners_billed: 3, billed_minor: shillings(6_000), members_not_billed_count: 1,
        participants: [
          who("l-zane", "Zane Otieno", { class_name: "Grade 10", role: "Captain", billed: true, amount_minor: shillings(2_000), invoice_status: "overdue" }),
          who("l-mia", "mia Wanjiru", { class_name: "Grade 2", billed: true, amount_minor: shillings(2_000), invoice_status: "paid" }),
          who("l-noor", "Noor Ali", { class_name: null, billed: true, amount_minor: shillings(2_000), invoice_status: "part_paid" }),
          who("l-abel", "Abel Kiprop", { class_name: "Grade 2", not_billed_reason: "joined_after_billing" }),
        ],
      }),
      row({
        activity_id: "a-chess", name: "Chess", category: "club", fee_id: null, fee_name: null, billable: false, members: 2, price_minor: null, price_source: null,
        participants: [who("l-c1", 'Chidi "Chess" Obi', { class_name: "Grade 3" }), who("l-c2", "Beth Njeri", { class_name: "Grade 3", role: "Treasurer" })],
      }),
      row({ activity_id: "a-judo", name: "Judo" }),
    ],
  });
}

describe("the roster in the report view", () => {
  it("lists every member by class in reading order (Grade 2 before Grade 10), no class last, then by name", () => {
    const karate = reportView(rosterReport()).rows.find((r) => r.name === "Karate")!;
    expect(karate.participants.map((p) => p.name)).toEqual(["Abel Kiprop", "mia Wanjiru", "Zane Otieno", "Noor Ali"]);
    expect(karate.participants.map((p) => p.className)).toEqual(["Grade 2", "Grade 2", "Grade 10", null]);
  });

  it("orders ties by admission number and treats the case of a name as nothing", () => {
    const a = { className: "Grade 4", name: "Sam", admissionNo: "A-2" };
    const b = { className: "Grade 4", name: "sam", admissionNo: "A-1" };
    expect(compareParticipants(a, b)).toBeGreaterThan(0);
    expect(compareParticipants(b, a)).toBeLessThan(0);
  });

  it("carries the server's amount and status, with the status and the reason in words", () => {
    const karate = reportView(rosterReport()).rows.find((r) => r.name === "Karate")!;
    const by = (n: string) => karate.participants.find((p) => p.name === n)!;
    expect(by("Zane Otieno")).toMatchObject({ role: "Captain", billed: true, amountMinor: shillings(2_000), status: "overdue", statusLabel: "Overdue", notBilledLabel: null });
    expect(by("Noor Ali")).toMatchObject({ status: "part_paid", statusLabel: "Part paid" });
    expect(by("mia Wanjiru")).toMatchObject({ statusLabel: "Paid" });
    expect(by("Abel Kiprop")).toMatchObject({ billed: false, amountMinor: null, status: null, statusLabel: null, notBilledLabel: "Joined after the term was billed" });
  });

  it("lists the members of an activity that bills nobody, and has an empty roster for an activity with no members", () => {
    const v = reportView(rosterReport());
    expect(v.rows.find((r) => r.name === "Chess")!.participants).toHaveLength(2);
    expect(v.rows.find((r) => r.name === "Judo")!.participants).toEqual([]);
  });
});

describe("what a member's billing cell says", () => {
  const v = reportView(rosterReport());
  const karate = v.rows.find((r) => r.name === "Karate")!;
  const chess = v.rows.find((r) => r.name === "Chess")!;

  it("gives the amount and the invoice's status for a billed member", () => {
    expect(participantBilling(karate.participants.find((p) => p.name === "Zane Otieno")!, karate)).toEqual({ amountMinor: shillings(2_000), text: "Overdue" });
  });
  it("gives the reason for a member of a billable activity who was not billed", () => {
    expect(participantBilling(karate.participants.find((p) => p.name === "Abel Kiprop")!, karate)).toEqual({ amountMinor: null, text: "Joined after the term was billed" });
  });
  it("gives nothing for a member of an activity that bills nobody", () => {
    expect(participantBilling(chess.participants[0]!, chess)).toEqual({ amountMinor: null, text: "" });
  });
});

describe("choosing what the rosters show", () => {
  const v = reportView(rosterReport());
  it("shows every activity, or the one picked, and falls back to all when the pick is no longer there", () => {
    expect(rosterRows(v, ALL_ACTIVITIES).map((r) => r.name)).toEqual(["Chess", "Judo", "Karate"]);
    expect(rosterRows(v, "a-karate").map((r) => r.name)).toEqual(["Karate"]);
    expect(rosterRows(v, "gone").map((r) => r.name)).toEqual(["Chess", "Judo", "Karate"]);
    expect(validRosterPick(v, "a-karate")).toBe("a-karate");
    expect(validRosterPick(v, "gone")).toBe(ALL_ACTIVITIES);
    expect(validRosterPick(v, ALL_ACTIVITIES)).toBe(ALL_ACTIVITIES);
  });

  it("counts the places and the activities with nobody in them", () => {
    expect(rosterSummary(rosterRows(v, ALL_ACTIVITIES))).toBe("6 places in 3 activities; 1 with nobody in it yet.");
    expect(rosterSummary(rosterRows(v, "a-karate"))).toBe("4 places in 1 activity.");
    expect(rosterSummary([])).toBe("There are no activities to list.");
    expect(rosterSummary(reportView(report({ activities: [row(), row({ activity_id: "a2", name: "B" })] })).rows)).toBe("0 places in 2 activities; 2 with nobody in them yet.");
    expect(memberCount(1)).toBe("1 member");
    expect(memberCount(12)).toBe("12 members");
  });

  it("says whether there is anything to download", () => {
    expect(hasParticipants(v, ALL_ACTIVITIES)).toBe(true);
    expect(hasParticipants(reportView(rosterReport()), "gone")).toBe(true);
    expect(hasParticipants(reportView(report({ activities: [row()] })), ALL_ACTIVITIES)).toBe(false);
  });
});

describe("participantsCsv", () => {
  it("writes one row per member with the activity on every row, money in whole shillings and the status and reason in words", () => {
    const text = participantsCsv(reportView(rosterReport()), ALL_ACTIVITIES, "KSh");
    expect(text.startsWith(BOM)).toBe(true);
    const lines = text.slice(1).split("\r\n");
    expect(lines).toHaveLength(1 + 2 + 4 + 1); // header, Chess 2, Karate 4, trailing break
    expect(splitCsvLine(lines[0]!)).toEqual(["Activity", "Admission no", "Learner", "Class", "Role", "Joined on", "Billed (KSh)", "Invoice status", "Not billed because"]);
    expect(splitCsvLine(lines[1]!)).toEqual(["Chess", "A-l-c2", "Beth Njeri", "Grade 3", "Treasurer", "2026-01-12", "", "", ""]);
    expect(splitCsvLine(lines[2]!)).toEqual(["Chess", "A-l-c1", 'Chidi "Chess" Obi', "Grade 3", "", "2026-01-12", "", "", ""]);
    expect(splitCsvLine(lines[3]!)).toEqual(["Karate", "A-l-abel", "Abel Kiprop", "Grade 2", "", "2026-01-12", "", "", "Joined after the term was billed"]);
    expect(splitCsvLine(lines[5]!)).toEqual(["Karate", "A-l-zane", "Zane Otieno", "Grade 10", "Captain", "2026-01-12", "2000", "Overdue", ""]);
    expect(splitCsvLine(lines[6]!)).toEqual(["Karate", "A-l-noor", "Noor Ali", "", "", "2026-01-12", "2000", "Part paid", ""]);
  });

  it("writes only the activity picked", () => {
    const lines = participantsCsv(reportView(rosterReport()), "a-chess", "KSh").slice(1).split("\r\n");
    expect(lines.filter((l) => l !== "").map((l) => splitCsvLine(l)[0])).toEqual(["Activity", "Chess", "Chess"]);
  });

  it("keeps a learner's name that starts like a formula from running in a spreadsheet", () => {
    const v = reportView(report({ activities: [row({ participants: [who("x", "=HYPERLINK(1)")] })] }));
    expect(splitCsvLine(participantsCsv(v, ALL_ACTIVITIES, "KSh").slice(1).split("\r\n")[1]!)[2]).toBe("'=HYPERLINK(1)");
  });
});

describe("the names of the roster files", () => {
  it("names the file after the year and the term, and after the activity when one is picked", () => {
    expect(rosterFileName("2026", "Term 1")).toBe("activity-rosters-2026-term-1.csv");
    expect(rosterFileName("2026", "Term 1", "Karate & Judo")).toBe("activity-roster-karate-judo-2026-term-1.csv");
  });
  it("proposes a title for the printed page", () => {
    expect(rosterPrintTitle("Kijani Ridge", "Term 1", null)).toBe("Activity rosters - Term 1 - Kijani Ridge");
    expect(rosterPrintTitle("Kijani Ridge", "Term 1", "Karate")).toBe("Activity roster - Karate - Term 1 - Kijani Ridge");
  });
});

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ");

describe("the rosters on the page", () => {
  const props = { view: reportView(rosterReport()), schoolName: "Kijani Ridge", yearLabel: "2026", termLabel: "Term 1", currency: "KSh", money };
  const markup = renderToStaticMarkup(createElement(ActivityRosters, props));

  it("has a table per activity, each member with class, role, what they were billed and its status", () => {
    const t = text(markup);
    expect(t).toContain("Who is in each activity");
    expect(t).toContain("6 places in 3 activities; 1 with nobody in it yet.");
    expect(markup.match(/<table/g)).toHaveLength(2); // Chess and Karate; Judo has nobody so no table
    expect(t).toContain("Nobody is in Judo yet.");
    expect(t).toContain("Zane Otieno");
    expect(t).toContain("Grade 10");
    expect(t).toContain("Captain");
    expect(t).toContain("KSh 2,000");
    expect(t).toContain("Overdue");
    expect(t).toContain("Joined after the term was billed");
    expect(t).toContain("No class");
    expect(t).toContain("Not billed: no fee linked"); // Chess
  });

  it("offers a choice of activity, the CSV and the print", () => {
    expect(markup).toContain("All activities");
    expect(markup).toContain('value="a-karate"');
    expect(text(markup)).toContain("Download participants (CSV)");
    expect(text(markup)).toContain("Print rosters");
  });

  it("has no choice of activity for a school with one activity", () => {
    const one = renderToStaticMarkup(createElement(ActivityRosters, { ...props, view: reportView(report({ activities: [row({ participants: [who("x", "Solo Learner")] })] })) }));
    expect(one).not.toContain("All activities");
    expect(text(one)).toContain("Solo Learner");
  });

  it("is not printed with the page: the print copy is added only while printing", () => {
    expect(markup).not.toContain("roster-print");
  });
});

describe("the printed roster", () => {
  const karate = reportView(rosterReport()).rows.find((r) => r.name === "Karate")!;
  const page = renderToStaticMarkup(createElement(RosterPrintSheet, { row: karate, schoolName: "Kijani Ridge", termLabel: "Term 1", printedOn: "4 January 2027" }));

  it("names the school, the activity, the term and who is in it, with a number for each", () => {
    const t = text(page);
    expect(t).toContain("Kijani Ridge");
    expect(t).toContain("Karate");
    expect(t).toContain("Sport · Term 1 · 4 members · printed 4 January 2027");
    expect(t).toContain("1 Abel Kiprop A-l-abel Grade 2");
    expect(t).toContain("3 Zane Otieno A-l-zane Grade 10 Captain");
    expect(t).toContain("4 Noor Ali A-l-noor No class");
  });

  it("says nothing about money or invoices: a roster is passed to patrons and put up for the team", () => {
    const t = text(page);
    expect(t).not.toMatch(/KSh|Overdue|Part paid|Unpaid|Paid|billed|Billed|invoice/);
  });

  it("names the patrons, and says when nobody is in the activity", () => {
    const withPatrons = reportView(report({ activities: [row({ name: "Judo", patrons: [{ teacher_user_id: "u1", full_name: "Mr Kamau" }, { teacher_user_id: "u2", full_name: "Ms Achieng" }] })] })).rows[0]!;
    const t = text(renderToStaticMarkup(createElement(RosterPrintSheet, { row: withPatrons, schoolName: "Kijani Ridge", termLabel: "Term 1", printedOn: "4 January 2027" })));
    expect(t).toContain("Patrons: Mr Kamau, Ms Achieng");
    expect(t).toContain("Nobody is in Judo yet.");
  });
});
