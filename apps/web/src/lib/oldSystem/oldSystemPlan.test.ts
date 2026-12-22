import { describe, expect, it } from "vitest";
import { buildClassIndex } from "../studentImport";
import type { OldGuardian, OldLedger, OldRider, OldStudent } from "./oldSystemFiles";
import { stageKey } from "./oldSystemFiles";
import {
  activityItems, balancesStep, changesOf, classOf, guardiansCsv, guardiansStep, learnersStep, madeUpEmail, placeholderName, ridersOf, skippedLearners, stageSummaries,
  UPDATE_FILE_CHANGES, UPDATE_FILE_ROWS, updateParts, updatesCsv, updatesStep, type OldFiles, type SchoolLearner, type SchoolNow, type UpdateRow,
} from "./oldSystemPlan";

// Made-up people only.
const guardian = (name: string, o: Partial<OldGuardian> = {}): OldGuardian => ({ name, phone: "0711 000 000", email: null, relationship: "mother", relationAsWritten: null, ...o });
let line = 1;
const student = (adm: string, o: Partial<OldStudent> = {}): OldStudent => ({
  line: ++line, admissionNo: adm, fullName: `Learner ${adm}`, gender: "female", className: "Grade 3 .", boarding: false, dateOfBirth: null, religion: null,
  status: "current", statusAsWritten: "1", balanceCents: 0, guardians: [], notes: [], ...o,
});
const classes = buildClassIndex([{ id: "g3", name: "Grade 3" }, { id: "pp1", name: "PP1" }]);
const school = (learners: Partial<SchoolLearner>[] = [], activityNames: string[] = []): SchoolNow => ({
  learners: learners.map((l, i) => ({ id: `id${i}`, admissionNo: "", classId: null, religion: null, dateOfBirth: null, ...l })),
  classIdByName: classes,
  activityNames,
});
const ledger = (rows: { adm: string; billed: Record<string, number>; balance?: number }[], items?: string[]): OldLedger => ({
  items: items ?? [...new Set(rows.flatMap((r) => Object.keys(r.billed)))],
  rows: rows.map((r, i) => {
    const total = Object.values(r.billed).reduce((a, b) => a + b, 0);
    return { line: i + 2, admissionNo: r.adm, name: `Learner ${r.adm}`, classLevel: "Grade 3", billed: new Map(Object.entries(r.billed)), totalBilledCents: total, totalBalanceCents: r.balance ?? total };
  }),
});

describe("skippedLearners", () => {
  it("counts the learners who left, the alumni and any other status: none of them is imported", () => {
    const files: OldFiles = { students: [student("A"), student("B", { status: "left" }), student("C", { status: "alumni" }), student("D", { status: "alumni" }), student("E", { status: "other" })] };
    expect(skippedLearners(files)).toEqual({ left: 1, alumni: 2, other: 1 });
  });
});

describe("learnersStep", () => {
  it("adds the current learners the school does not have, finding the class without its stray dot; leavers and learners already in are not added", () => {
    const files: OldFiles = {
      students: [
        student("NEW-1", { dateOfBirth: "2016-01-02", boarding: true }),
        student("in-1"),
        student("LEFT-1", { status: "left" }),
        student("NEW-2", { className: "PP1", gender: "male" }),
      ],
    };
    const step = learnersStep(files, school([{ admissionNo: "IN-1" }]));
    expect(step.alreadyIn).toBe(1);
    expect(step.problems).toEqual([]);
    expect(step.toAdd).toEqual([
      { line: files.students![0]!.line, admissionNo: "NEW-1", fullName: "Learner NEW-1", gender: "female", dateOfBirth: "2016-01-02", boarding: true, classId: "g3" },
      { line: files.students![3]!.line, admissionNo: "NEW-2", fullName: "Learner NEW-2", gender: "male", dateOfBirth: null, boarding: false, classId: "pp1" },
    ]);
  });

  it("a class the school does not have, no class or no gender is a problem for that learner, and the missing classes are listed once with a count", () => {
    const files: OldFiles = {
      students: [student("A", { className: "Grade 9 ." }), student("B", { className: "Grade 9 ." }), student("C", { className: "" }), student("D", { gender: null })],
    };
    const step = learnersStep(files, school());
    expect(step.toAdd).toEqual([]);
    expect(step.missingClasses).toEqual([{ name: "Grade 9", learners: 2 }]);
    expect(step.problems.map((p) => p.message)).toEqual([
      'Learner A: class "Grade 9" is not one of this year\'s classes.',
      'Learner B: class "Grade 9" is not one of this year\'s classes.',
      "Learner C: no class.",
      "Learner D: no gender (male or female).",
    ]);
  });
});

describe("classOf", () => {
  it("the whole name first, else the short name in brackets at the end; nothing else is guessed", () => {
    expect(classOf("Grade 3 .", classes)).toBe("g3");
    expect(classOf("Pre-Primary 1 (PP1) .", classes)).toBe("pp1");
    expect(classOf("Pre-Primary 2 (PP2)", classes)).toBeUndefined();
    expect(classOf("PP1 extra", classes)).toBeUndefined();
  });
});

describe("guardiansStep", () => {
  it("one row per guardian of each current learner in the school; guardians of learners not in yet wait; leavers' guardians are left out", () => {
    const files: OldFiles = {
      students: [
        student("A", { guardians: [guardian("Grace Test"), guardian("Peter Test", { relationship: "father" })] }),
        student("B", { guardians: [guardian("Grace Test")] }),
        student("L", { status: "left", guardians: [guardian("Gone Test")] }),
      ],
    };
    const step = guardiansStep(files, school([{ admissionNo: "a" }]), { keepMadeUpEmails: false });
    expect(step.rows.map((r) => [r.admissionNo, r.guardianName, r.relationship])).toEqual([["A", "Grace Test", "mother"], ["A", "Peter Test", "father"]]);
    expect(step.waitingForLearners).toBe(1);
  });

  it("leaves out e-mails the old system made up (unless asked), e-mails and phones the API would refuse; counts relations sent as guardian", () => {
    const files: OldFiles = {
      students: [
        student("A", {
          guardians: [
            guardian("Grace Test", { email: "grace.test-203@example.com" }),
            guardian("Peter Test", { email: "peter@family.example", relationship: "guardian", relationAsWritten: "brother" }),
            guardian("Bad Mail", { email: "x@example.com..", phone: "12" }),
          ],
        }),
      ],
    };
    const off = guardiansStep(files, school([{ admissionNo: "A" }]), { keepMadeUpEmails: false });
    expect(off.rows.map((r) => [r.email, r.phone])).toEqual([["", "0711 000 000"], ["peter@family.example", "0711 000 000"], ["", ""]]);
    expect(off).toMatchObject({ madeUpEmailsLeftOut: 1, madeUpEmailsKept: 0, badEmailsLeftOut: 1, badPhonesLeftOut: 1, relationsAsGuardian: 1 });
    const on = guardiansStep(files, school([{ admissionNo: "A" }]), { keepMadeUpEmails: true });
    expect(on.rows[0]!.email).toBe("grace.test-203@example.com");
    expect(on).toMatchObject({ madeUpEmailsLeftOut: 0, madeUpEmailsKept: 1 });
  });

  it("lists placeholder names and a name with no contact on more than one learner (each learner will get their own)", () => {
    const noContact = { phone: null, email: null };
    const files: OldFiles = {
      students: [
        student("A", { guardians: [guardian("Hussein Parent2"), guardian("Amina Test", noContact)] }),
        student("B", { guardians: [guardian("amina test", noContact), guardian("Faith Father")] }),
        student("C", { guardians: [guardian("Solo Test", noContact)] }),
      ],
    };
    const step = guardiansStep(files, school([{ admissionNo: "A" }, { admissionNo: "B" }, { admissionNo: "C" }]), { keepMadeUpEmails: false });
    expect(step.placeholderNames).toEqual(["Faith Father", "Hussein Parent2"]);
    expect(step.noContactRepeats).toEqual([{ name: "amina test", learners: 2 }]);
  });

  it("guardiansCsv writes the import's columns, a comma in a name quoted", () => {
    expect(guardiansCsv([{ line: 2, admissionNo: "A", guardianName: "Test, Grace", relationship: "mother", phone: "0711", email: "" }])).toBe(
      'admission_no,guardian_name,relationship,phone,email\nA,"Test, Grace",mother,0711,',
    );
  });
});

describe("madeUpEmail / placeholderName", () => {
  it("a name, a dash and a number before the @ is made up; a plain address is not", () => {
    expect(madeUpEmail("grace.wanjiku-203@liteview.example")).toBe(true);
    expect(madeUpEmail("peter-5412046@gmail.com")).toBe(true);
    expect(madeUpEmail("grace.wanjiku@gmail.com")).toBe(false);
    expect(madeUpEmail("grace-w@gmail.com")).toBe(false);
  });

  it("Parent2, a trailing Father/Mother or a single word is a placeholder", () => {
    expect(["Parent2 Parent2", "Hussein Parent2", "Faith Father", "Lilian Mother", "Jane"].every(placeholderName)).toBe(true);
    expect(["Grace Wanjiku", "Mother Teresa Test", "Fatherson Test"].some(placeholderName)).toBe(false);
  });
});

const rider = (adm: string, stage: string, trip: OldRider["trip"], priceCents: number | null = null): OldRider => ({ line: ++line, admissionNo: adm, name: adm, stage, trip, priceCents });

describe("stageSummaries / ridersOf", () => {
  it("one entry per stage (same areas in any order), riders by trip, the old price most often charged; leavers left out; most riders first", () => {
    const files: OldFiles = {
      students: [student("A"), student("B"), student("C"), student("D"), student("L", { status: "left" })],
      riders: [rider("A", "X,Y", "two_way", 400000), rider("B", "y, x", "two_way", 400000), rider("C", "X,Y", "one_way", 250000), rider("D", "Z", "two_way", 500000), rider("L", "Z", "two_way", 1)],
    };
    expect(stageSummaries(files)).toEqual([
      { stage: "X,Y", key: stageKey("X,Y"), riders: 3, twoWay: 2, oneWay: 1, oldPriceCents: { two_way: 400000, one_way: 250000 } },
      { stage: "Z", key: "Z", riders: 1, twoWay: 1, oneWay: 0, oldPriceCents: { two_way: 500000 } },
    ]);
  });

  it("without a transport report, the riders come from the ledger's bus charges", () => {
    const files: OldFiles = { ledger: ledger([{ adm: "A", billed: { "X,Y - One Way Charge": 250000, Tuition: 1000 } }]) };
    expect(ridersOf(files).map((r) => [r.admissionNo, r.stage, r.trip])).toEqual([["A", "X,Y", "one_way"]]);
  });
});

describe("activityItems", () => {
  const l = ledger([
    { adm: "A", billed: { Ballet: 1500, French: 500, "X - Two Way Charge": 4000 } },
    { adm: "B", billed: { French: 500, Shirt: 600 } },
    { adm: "C", billed: { French: 500, Karate: 1500 } },
  ], ["Ballet", "French", "X - Two Way Charge", "Shirt", "Karate", "Tuition"]);

  it("offers every billed item but bus charges, with the school's activity of that name; suggests those fewer than half the learners take", () => {
    expect(activityItems(l, { activityNames: ["ballet", "French", "Karate"] })).toEqual([
      { item: "Ballet", learners: 1, activity: "ballet", suggested: true },
      { item: "French", learners: 3, activity: "French", suggested: false },
      { item: "Karate", learners: 1, activity: "Karate", suggested: true },
      { item: "Shirt", learners: 1, activity: null, suggested: false },
    ]);
  });

  it("two activities with one name match neither; no ledger, nothing", () => {
    expect(activityItems(l, { activityNames: ["Ballet", "Ballet."] })[0]).toMatchObject({ item: "Ballet", activity: null });
    expect(activityItems(undefined, { activityNames: ["Ballet"] })).toEqual([]);
  });
});

describe("updatesStep / updatesCsv", () => {
  const files: OldFiles = {
    students: [
      student("A", { religion: "Christian", dateOfBirth: "2016-01-02" }),
      student("B", { religion: "Muslim", dateOfBirth: "2015-05-06" }),
      student("NEW", { religion: "Christian" }),
      student("L", { status: "left", religion: "Christian" }),
    ],
    riders: [rider("A", "X,Y", "two_way"), rider("B", "Q", "one_way"), rider("NEW", "X,Y", "one_way"), rider("L", "X,Y", "two_way")],
    ledger: ledger([{ adm: "A", billed: { Ballet: 1500, Karate: 1500, French: 500 } }, { adm: "B", billed: { Ballet: 1500 } }, { adm: "L", billed: { Ballet: 1 } }]),
  };
  const now = school([
    { admissionNo: "A", religion: null, dateOfBirth: null },
    { admissionNo: "B", religion: "Catholic", dateOfBirth: "2015-01-01" },
  ], ["Ballet", "Karate", "French"]);
  const choices = { stageStops: new Map([[stageKey("X,Y"), { route: "Route 1", stop: "Kag" }]]), activityItems: new Set(["Ballet", "Karate"]) };

  it("fills only what the school does not have, sets the matched stop and trip, adds ticked activities; leavers skipped, learners not in yet wait", () => {
    const step = updatesStep(files, now, choices);
    expect(step.rows).toEqual([
      { line: files.students![0]!.line, admissionNo: "A", religion: "Christian", dateOfBirth: "2016-01-02", route: "Route 1", stop: "Kag", trip: "two_way", activities: ["Ballet", "Karate"] },
      { line: files.students![1]!.line, admissionNo: "B", activities: ["Ballet"] },
    ]);
    expect(step).toMatchObject({ waitingForLearners: 1, ridersPlaced: 1, ridersUnmatched: 1, activitiesAdded: 3, religionsFilled: 1, datesOfBirthFilled: 1 });
  });

  it("writes only the columns some row uses, activities joined with ;", () => {
    const step = updatesStep(files, now, choices);
    expect(updatesCsv(step.rows)).toBe("admission_no,religion,date_of_birth,route,stop,trip,activities\nA,Christian,2016-01-02,Route 1,Kag,two_way,Ballet;Karate\nB,,,,,,Ballet");
    expect(updatesCsv([{ line: 2, admissionNo: "B", activities: ["Ballet"] }])).toBe("admission_no,activities\nB,Ballet");
  });
});

describe("changesOf / updateParts", () => {
  it("counts a row at the most it can change: details once, the bus once, each activity", () => {
    expect(changesOf({ line: 2, admissionNo: "A", religion: "Christian", dateOfBirth: "2016-01-02", route: "R", stop: "S", trip: "two_way", activities: ["Ballet", "Karate"] })).toBe(4);
    expect(changesOf({ line: 2, admissionNo: "A", religion: "Christian" })).toBe(1);
    expect(changesOf({ line: 2, admissionNo: "A" })).toBe(0);
  });

  it("cuts the rows, in order, so no part has more rows or changes than the API takes", () => {
    const rows: UpdateRow[] = Array.from({ length: 7 }, (_, i) => ({ line: i + 2, admissionNo: `A${i}`, route: "R", stop: "S", trip: "two_way", activities: i === 3 ? ["Ballet", "Karate"] : [] }));
    // rows: 1 1 1 3 1 1 1 changes; at most 3 rows and 4 changes a part
    const parts = updateParts(rows, 3, 4);
    expect(parts.map((p) => p.map((r) => r.admissionNo))).toEqual([["A0", "A1", "A2"], ["A3", "A4"], ["A5", "A6"]]);
    expect(updateParts(rows).length).toBe(1);
    expect(updateParts([])).toEqual([]);
  });

  it("by default a part has at most 1,000 rows (the API's limit) and 500 changes (a save that fits in a request's time)", () => {
    expect([UPDATE_FILE_ROWS, UPDATE_FILE_CHANGES]).toEqual([1000, 500]);
    const quiet: UpdateRow[] = Array.from({ length: 2500 }, (_, i) => ({ line: i + 2, admissionNo: `A${i}` }));
    expect(updateParts(quiet).map((p) => p.length)).toEqual([1000, 1000, 500]);
    const busy: UpdateRow[] = Array.from({ length: 900 }, (_, i) => ({ line: i + 2, admissionNo: `B${i}`, religion: "Christian", route: "R", stop: "S", trip: "two_way", activities: ["Ballet"] }));
    expect(updateParts(busy).map((p) => p.length)).toEqual([166, 166, 166, 166, 166, 70]);
  });
});

describe("balancesStep", () => {
  it("needs the students file and the ledger", () => {
    expect(balancesStep({ students: [student("A")] }, school()).available).toBe(false);
  });

  it("the older balance is the balance minus this term's ledger balance: owed is brought in, credit is listed, a learner not in the ledger is listed", () => {
    const files: OldFiles = {
      students: [
        student("OWES", { balanceCents: 3472500 }),
        student("EVEN", { balanceCents: 1000000 }),
        student("CREDIT", { balanceCents: 1560000 }),
        student("NOLEDGER", { balanceCents: 500000 }),
        student("WAIT", { balanceCents: 900000 }),
        student("LEFT", { balanceCents: 999999, status: "left" }),
      ],
      ledger: ledger([
        { adm: "OWES", billed: { Tuition: 3105000 } },
        { adm: "EVEN", billed: { Tuition: 1200000 }, balance: 1000000 },
        { adm: "CREDIT", billed: { Tuition: 2660000 } },
        { adm: "WAIT", billed: { Tuition: 100000 } },
      ]),
    };
    const step = balancesStep(files, school([{ admissionNo: "OWES" }, { admissionNo: "EVEN" }, { admissionNo: "CREDIT" }, { admissionNo: "NOLEDGER" }]));
    expect(step.items.map((i) => [i.admissionNo, i.cents])).toEqual([["OWES", 367500]]);
    expect(step.totalCents).toBe(367500);
    expect(step.credits.map((i) => [i.admissionNo, i.cents])).toEqual([["CREDIT", 1100000]]);
    expect(step.notInLedger.map((i) => i.admissionNo)).toEqual(["NOLEDGER"]);
    expect(step.waitingForLearners).toBe(1);
  });
});
