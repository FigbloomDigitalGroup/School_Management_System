import { describe, expect, it } from "vitest";
import { parseCsvText, parseHtmlTable } from "./tableFiles";
import { ledgerTransportItem, moneyCents, oldDate, readOldFile, recogniseOldFile, ridersFromLedger, stageKey, tripOf } from "./oldSystemFiles";

// Made-up people only: the shape of the old system's exports, none of its data.
const G = (n: number) => `guardian_${n}_name,guardian_${n}_phone,guardian_${n}_email,guardian_${n}_id_no,guardian_${n}_relation,guardian_${n}_occupation,guardian_${n}_profession,guardian_${n}_status`;
const STUDENTS_HEADER = `first_name,middle_name,last_name,full_name,class,admission_no,gender,dob,admission_date,upi_number,birth_cert_no,boarding_day,allergies,former_school,entry_marks,religion,house,residence,hospital,balance,status,date_left,reason,scholarship,${G(1)},${G(2)},suspension_reason,alumni_year,alumni_reason`;
const g = (name = "", phone = "", email = "", relation = "", status = "Active") => `${name},${phone},${email},,${relation},,,${name ? status : ""}`;
const student = (o: { full: string; cls: string; adm: string; gender?: string; dob?: string; religion?: string; balance?: string; status?: string; g1?: string; g2?: string; boarding?: string }) =>
  `,,,${o.full},${o.cls},${o.adm},${o.gender ?? "Female"},${o.dob ?? ""},,,,${o.boarding ?? "Day"},,,,${o.religion ?? ""},,,,${o.balance ?? "0.00"},${o.status ?? "1"},,,0,${o.g1 ?? g()},${o.g2 ?? g()},,,`;

const studentsCsv = [
  STUDENTS_HEADER,
  student({ full: "Achieng  Test Otieno", cls: "Grade 3 .", adm: "TST-0001-2026", dob: "08 Sep 2016", religion: "Christian", balance: '"34,725.00"', g1: g("Mary Otieno", "0711 000 001", "mary.otieno-12@example.com", "mother"), g2: g("Peter Otieno", "0000000000", "peter@family.example", "brother") }),
  student({ full: "Baraka Test", cls: "PP1", adm: "TST/5410001", gender: "Male", dob: "31 Feb 2019", status: "0" }),
  student({ full: "Chebet Test", cls: "Grade 9 .", adm: "TST-0003-2025", status: "3", boarding: "Boarding" }),
  student({ full: "Duplicate Test", cls: "PP2", adm: "tst-0001-2026" }),
  student({ full: "No Number", cls: "PP2", adm: "" }),
].join("\n");

describe("recogniseOldFile / readOldFile: students and parents", () => {
  const rows = parseCsvText(studentsCsv);

  it("is recognised by its header", () => {
    expect(recogniseOldFile(rows)).toBe("students");
  });

  it("reads each learner: name tidied, class as written, date, religion, balance in cents, status, guardians", () => {
    const f = readOldFile(rows);
    if (f?.kind !== "students") throw new Error("not students");
    const [a, b, c] = f.students;
    expect(a).toMatchObject({
      line: 2, admissionNo: "TST-0001-2026", fullName: "Achieng Test Otieno", gender: "female", className: "Grade 3 .", boarding: false,
      dateOfBirth: "2016-09-08", religion: "Christian", status: "current", balanceCents: 3472500,
    });
    expect(a!.guardians).toEqual([
      { name: "Mary Otieno", phone: "0711 000 001", email: "mary.otieno-12@example.com", relationship: "mother", relationAsWritten: null },
      // a run of zeros is no phone; a relation that is not mother/father/guardian is "guardian", the word kept for the notes
      { name: "Peter Otieno", phone: null, email: "peter@family.example", relationship: "guardian", relationAsWritten: "brother" },
    ]);
    expect(b).toMatchObject({ status: "left", statusAsWritten: "0", dateOfBirth: null, gender: "male" });
    expect(b!.notes[0]).toMatch(/31 Feb 2019.*not a date/);
    expect(c).toMatchObject({ status: "alumni", boarding: true });
  });

  it("reads a repeated admission number (any case) once, and leaves a row with none out, saying so", () => {
    const f = readOldFile(rows);
    if (f?.kind !== "students") throw new Error("not students");
    expect(f.students).toHaveLength(3);
    expect(f.problems).toEqual([
      { line: 5, message: "Admission number tst-0001-2026 is also on line 2: only the first is read." },
      { line: 6, message: "No admission number: the row is left out." },
    ]);
  });
});

describe("readOldFile: the same list saved as .xlsx", () => {
  it("names the column admission_number and has no full_name: recognised, the name made from its parts", () => {
    const rows = [
      ["first_name", "middle_name", "last_name", "class", "admission_number", "gender", "dob", "status", "balance", "guardian_1_name", "guardian_1_phone", "guardian_1_relation"],
      ["Achieng", "", "Otieno", "PP1", "TST-1", "Female", "08 Sep 2020", "1", "100.00", "Mary Otieno", "0711000001", "Mother"],
    ];
    expect(recogniseOldFile(rows)).toBe("students");
    const f = readOldFile(rows);
    if (f?.kind !== "students") throw new Error("not students");
    expect(f.students[0]).toMatchObject({ admissionNo: "TST-1", fullName: "Achieng Otieno", dateOfBirth: "2020-09-08", balanceCents: 10000 });
    expect(f.students[0]!.guardians[0]).toMatchObject({ name: "Mary Otieno", relationship: "mother" });
  });
});

describe("readOldFile: invoice ledger (HTML .xls)", () => {
  const html = `<table><thead><tr><th>#</th><th>ADM No</th><th>Student Name</th><th>Class Level</th><th>Invoice Ref(s)</th>
    <th>STAGE A,STAGE B - Two Way Charge (Billed)</th><th>STAGE A,STAGE B - Two Way Charge (Paid)</th><th>STAGE A,STAGE B - Two Way Charge (Balance)</th>
    <th>Ballet (Billed)</th><th>Ballet (Paid)</th><th>Ballet (Balance)</th>
    <th>Tuition (Billed)</th><th>Tuition (Paid)</th><th>Tuition (Balance)</th><th>Grand Total Billed</th><th>Total Balance</th></tr></thead>
    <tbody><tr><td>1</td><td>TST-0001-2026</td><td>Achieng  Test Otieno</td><td>Grade 3</td><td>INV-1</td><td>4000</td><td>0</td><td>4000</td><td>1500</td><td>0</td><td>1500</td><td>12000</td><td>2000</td><td>10000</td><td><strong>17500</strong></td><td><strong>15500</strong></td></tr>
    <tr><td>2</td><td>TST-0009-2026</td><td>Other Test</td><td>Grade 3</td><td>INV-2</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>12000</td><td>0</td><td>12000</td><td>12000</td><td>12000</td></tr>
    <tr><td></td><td></td><td>Totals</td></tr></tbody></table>`;
  const rows = parseHtmlTable(html);

  it("is recognised, and reads what each learner was billed per item, the total and what is still owed", () => {
    expect(recogniseOldFile(rows)).toBe("ledger");
    const f = readOldFile(rows);
    if (f?.kind !== "ledger") throw new Error("not a ledger");
    expect(f.ledger.items).toEqual(["STAGE A,STAGE B - Two Way Charge", "Ballet", "Tuition"]);
    expect(f.ledger.rows).toHaveLength(2);
    expect(f.ledger.rows[0]).toMatchObject({ admissionNo: "TST-0001-2026", name: "Achieng Test Otieno", totalBilledCents: 1750000, totalBalanceCents: 1550000 });
    expect([...f.ledger.rows[0]!.billed]).toEqual([["STAGE A,STAGE B - Two Way Charge", 400000], ["Ballet", 150000], ["Tuition", 1200000]]);
    expect([...f.ledger.rows[1]!.billed.keys()]).toEqual(["Tuition"]);
  });

  it("gives the riders its bus charges show", () => {
    const f = readOldFile(rows);
    if (f?.kind !== "ledger") throw new Error("not a ledger");
    expect(ridersFromLedger(f.ledger)).toEqual([{ line: 2, admissionNo: "TST-0001-2026", name: "Achieng Test Otieno", stage: "STAGE A,STAGE B", trip: "two_way", priceCents: 400000 }]);
  });
});

describe("readOldFile: transport report", () => {
  const rows = [
    ["ADM", "Student Name", "Class (Billed)", "Route / Stage", "Way", "Invoiced", "Paid", "Balance", "%"],
    ["TST-0001-2026", "Achieng Test Otieno", "Grade 3", "STAGE A,STAGE B", "Both Ways", "4000", "0", "4000", "0"],
    ["TST-0002-2026", "Other Test", "Grade 3", "STAGE A,STAGE B", "One Way", "2500", "0", "2500", "0"],
    ["TST-0003-2026", "Third Test", "Grade 3", "STAGE C", "Sometimes", "2500", "0", "2500", "0"],
    ["GRAND TOTALS", "", "", "", "", "9000", "0", "9000", "0"],
  ];

  it("is recognised; reads stage, trip and price; leaves the totals row out; a Way it cannot read is a problem, not a guess", () => {
    expect(recogniseOldFile(rows)).toBe("transport");
    const f = readOldFile(rows);
    if (f?.kind !== "transport") throw new Error("not transport");
    expect(f.riders).toEqual([
      { line: 2, admissionNo: "TST-0001-2026", name: "Achieng Test Otieno", stage: "STAGE A,STAGE B", trip: "two_way", priceCents: 400000 },
      { line: 3, admissionNo: "TST-0002-2026", name: "Other Test", stage: "STAGE A,STAGE B", trip: "one_way", priceCents: 250000 },
    ]);
    expect(f.problems).toEqual([{ line: 4, message: 'Way "Sometimes" is neither one way nor both ways: the rider is left out.' }]);
  });

  it("is the same report with its ADM column renamed (admission_no, ADM No, Admission Number), not taken for a ledger", () => {
    for (const name of ["admission_no", "ADM No", "Admission Number"]) {
      const renamed = [[name, ...rows[0]!.slice(1)], ...rows.slice(1)];
      expect(recogniseOldFile(renamed)).toBe("transport");
      const f = readOldFile(renamed);
      if (f?.kind !== "transport") throw new Error("not transport");
      expect(f.riders.map((r) => r.admissionNo)).toEqual(["TST-0001-2026", "TST-0002-2026"]);
    }
  });

  it("anything else is not recognised", () => {
    expect(recogniseOldFile([["admission_no", "full_name", "gender"]])).toBeNull();
    expect(readOldFile([])).toBeNull();
  });
});

describe("value readers", () => {
  it("oldDate: day month year, ISO and day/month/year; impossible dates and other text are invalid", () => {
    expect(oldDate("08 Sep 2010")).toBe("2010-09-08");
    expect(oldDate("1 September 2010")).toBe("2010-09-01");
    expect(oldDate("2010-09-08")).toBe("2010-09-08");
    expect(oldDate("08/09/2010")).toBe("2010-09-08");
    expect(oldDate("")).toBeNull();
    expect(oldDate("29 Feb 2023")).toBe("invalid");
    expect(oldDate("soon")).toBe("invalid");
  });

  it("moneyCents", () => {
    expect(moneyCents("34,725.00")).toBe(3472500);
    expect(moneyCents("-11000")).toBe(-1100000);
    expect(moneyCents("")).toBeNull();
    expect(moneyCents("abc")).toBeNaN();
  });

  it("tripOf and ledgerTransportItem", () => {
    expect(tripOf("Both Ways")).toBe("two_way");
    expect(tripOf("One Way")).toBe("one_way");
    expect(tripOf("")).toBeNull();
    expect(ledgerTransportItem("KARAGITA,MEDINA - One Way Charge")).toEqual({ stage: "KARAGITA,MEDINA", trip: "one_way" });
    expect(ledgerTransportItem("Ballet")).toBeNull();
  });

  it("stageKey: same areas in any order, case, spacing or kind of quote are one stage", () => {
    expect(stageKey(`CHIEF"S CAMP, LILY WATERS,shooters`)).toBe(stageKey("Shooters,Chief's Camp,Lily  Waters"));
    expect(stageKey("A,B")).not.toBe(stageKey("A,B,C"));
  });
});
