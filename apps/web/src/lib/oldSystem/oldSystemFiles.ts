/**
 * The old system's own exports, read as they are (docs/OLD-SYSTEM-IMPORT.md): the "students and parents" list, the detailed invoice
 * ledger and the transport report. Each is recognised by its header, whatever the file is called, and turned into plain records; what a
 * row says that cannot be used is kept as a note on that row, never guessed. Nothing here talks to the network.
 */

export type OldFileKind = "students" | "ledger" | "transport";

export interface OldGuardian {
  name: string;
  /** As written, or null: blank, or a run of zeros (the old system's "no number"). */
  phone: string | null;
  email: string | null;
  /** "mother", "father" or "guardian": anything else, or blank, is "guardian". */
  relationship: "mother" | "father" | "guardian";
  /** The relation as the file wrote it, when it was not one of the three. */
  relationAsWritten: string | null;
}

export type OldStatus = "current" | "left" | "alumni" | "other";

export interface OldStudent {
  /** The line of the file (the header is line 1). */
  line: number;
  admissionNo: string;
  fullName: string;
  gender: "male" | "female" | null;
  /** As the file wrote it, e.g. "Grade 3 ." (the import compares class names without stray punctuation). Empty when the file has none. */
  className: string;
  boarding: boolean;
  /** yyyy-mm-dd, or null (blank, or not a date: see `notes`). */
  dateOfBirth: string | null;
  religion: string | null;
  status: OldStatus;
  /** What the status cell said, for the notes ("0", "3", ...). */
  statusAsWritten: string;
  /** The whole balance the old system shows for the learner, in cents (it includes this term's invoice), or null when blank. */
  balanceCents: number | null;
  guardians: OldGuardian[];
  notes: string[];
}

export interface OldLedgerRow {
  line: number;
  admissionNo: string;
  name: string;
  classLevel: string;
  /** Billed per item, in cents, only the items billed something (> 0). */
  billed: Map<string, number>;
  totalBilledCents: number;
  /** What is still owed on these invoices. */
  totalBalanceCents: number;
}

export interface OldLedger {
  /** Every item column of the ledger, in the file's order. */
  items: string[];
  rows: OldLedgerRow[];
}

export type Trip = "two_way" | "one_way";

export interface OldRider {
  line: number;
  admissionNo: string;
  name: string;
  /** The "Route / Stage": the old system's name for a price band, a list of areas, e.g. "KARAGITA,MEDINA,POLICE POST". */
  stage: string;
  trip: Trip;
  /** What the old system charged for the term, in cents (null when not given). */
  priceCents: number | null;
}

export interface FileProblem {
  line: number;
  message: string;
}

export type OldFile =
  | { kind: "students"; students: OldStudent[]; problems: FileProblem[] }
  | { kind: "ledger"; ledger: OldLedger; problems: FileProblem[] }
  | { kind: "transport"; riders: OldRider[]; problems: FileProblem[] };

/** A header cell as it is compared: lower case, one space between words. */
const headerKey = (h: string) => h.replace(/^\uFEFF/, "").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * What the transport report's admission number column may be called: the old system writes "ADM"; a school that saved the report as CSV
 * and renamed that column to match Figbloom's templates (admission_no) has the same report.
 */
const TRANSPORT_ADMISSION_HEADERS = ["adm", "adm no", "admission_no", "admission no", "admission_number", "admission number"];

/** Where the transport report's admission number is, or -1. */
function transportAdmissionAt(keys: readonly string[]): number {
  return keys.findIndex((k) => TRANSPORT_ADMISSION_HEADERS.includes(k));
}

/** Which of the three exports these rows are (by the header row), or null. */
export function recogniseOldFile(rows: readonly string[][]): OldFileKind | null {
  const keys = (rows[0] ?? []).map(headerKey);
  const header = new Set(keys);
  // The CSV export names the column admission_no; the same list saved as .xlsx names it admission_number.
  if ((header.has("admission_no") || header.has("admission_number")) && header.has("guardian_1_name")) return "students";
  // Before the ledger: the transport report also has "Student Name" and a "(Billed)" column, and may have its ADM column renamed "ADM No".
  if (transportAdmissionAt(keys) >= 0 && header.has("route / stage") && header.has("way")) return "transport";
  if (header.has("adm no") && header.has("student name") && [...header].some((h) => h.endsWith("(billed)"))) return "ledger";
  return null;
}

/** Reads rows of any of the three exports. */
export function readOldFile(rows: readonly string[][]): OldFile | null {
  switch (recogniseOldFile(rows)) {
    case "students":
      return readStudents(rows);
    case "ledger":
      return readLedger(rows);
    case "transport":
      return readTransport(rows);
    default:
      return null;
  }
}

/** "34,725.00" -> 3472500 cents; blank -> null; not a number -> NaN. */
export function moneyCents(raw: string): number | null {
  const v = raw.replace(/,/g, "").replace(/^KES\s*|^KSh\s*/i, "").trim();
  if (v === "") return null;
  if (!/^-?\d+(\.\d{1,2})?$/.test(v)) return NaN;
  return Math.round(Number(v) * 100);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function isoDate(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** "08 Sep 2010", "2010-09-08" or "08/09/2010" (day first) -> "2010-09-08"; blank -> null; anything else -> "invalid". */
export function oldDate(raw: string): string | null | "invalid" {
  const v = raw.trim();
  if (!v) return null;
  let m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s-]+(\d{4})$/.exec(v);
  if (m) {
    const month = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1;
    return month > 0 ? (isoDate(Number(m[3]), month, Number(m[1])) ?? "invalid") : "invalid";
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3])) ?? "invalid";
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  if (m) return isoDate(Number(m[3]), Number(m[2]), Number(m[1])) ?? "invalid";
  return "invalid";
}

function gender(raw: string): "male" | "female" | null {
  const v = raw.trim().toLowerCase();
  if (["male", "m", "boy"].includes(v)) return "male";
  if (["female", "f", "girl"].includes(v)) return "female";
  return null;
}

function status(raw: string): OldStatus {
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "active" || v === "current") return "current";
  if (v === "0" || v === "inactive" || v === "left") return "left";
  if (v === "3" || v === "alumni" || v === "graduated") return "alumni";
  return "other";
}

/** A phone cell: blank, or only zeros and separators (the old system's "no number"), is no phone. */
function phone(raw: string): string | null {
  const v = raw.trim();
  if (!v || /^[0\s+()-]*$/.test(v)) return null;
  return v;
}

const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

function readStudents(rows: readonly string[][]): OldFile {
  const header = rows[0]!.map(headerKey);
  const at = (name: string) => header.indexOf(name);
  const problems: FileProblem[] = [];
  const students: OldStudent[] = [];
  const seen = new Map<string, number>();
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const cell = (name: string) => {
      const idx = at(name);
      return idx >= 0 ? (cells[idx] ?? "").trim() : "";
    };
    const admissionNo = cell("admission_no") || cell("admission_number");
    if (!admissionNo) {
      problems.push({ line, message: "No admission number: the row is left out." });
      return;
    }
    const key = admissionNo.toLowerCase();
    if (seen.has(key)) {
      problems.push({ line, message: `Admission number ${admissionNo} is also on line ${seen.get(key)}: only the first is read.` });
      return;
    }
    seen.set(key, line);
    const notes: string[] = [];
    const fullName = tidy(cell("full_name") || [cell("first_name"), cell("middle_name"), cell("last_name")].join(" "));
    const dob = oldDate(cell("dob") || cell("date_of_birth"));
    if (dob === "invalid") notes.push(`Date of birth "${cell("dob") || cell("date_of_birth")}" is not a date: left blank.`);
    const balance = moneyCents(cell("balance"));
    if (Number.isNaN(balance)) notes.push(`Balance "${cell("balance")}" is not an amount: no balance is brought in.`);
    const guardians: OldGuardian[] = [];
    for (let n = 1; n <= 9; n++) {
      if (at(`guardian_${n}_name`) < 0) break;
      const name = tidy(cell(`guardian_${n}_name`));
      if (!name) continue;
      const relRaw = cell(`guardian_${n}_relation`).toLowerCase();
      const relationship = relRaw === "mother" || relRaw === "father" ? relRaw : "guardian";
      guardians.push({
        name,
        phone: phone(cell(`guardian_${n}_phone`)),
        email: cell(`guardian_${n}_email`) || null,
        relationship,
        relationAsWritten: relRaw && relRaw !== relationship ? cell(`guardian_${n}_relation`) : null,
      });
    }
    const boardingCell = (cell("boarding_day") || cell("boarding")).toLowerCase();
    students.push({
      line,
      admissionNo,
      fullName,
      gender: gender(cell("gender")),
      className: cell("class"),
      boarding: ["boarding", "boarder", "yes", "true", "1"].includes(boardingCell),
      dateOfBirth: dob === "invalid" ? null : dob,
      religion: cell("religion") || null,
      status: status(cell("status")),
      statusAsWritten: cell("status"),
      balanceCents: Number.isNaN(balance) ? null : balance,
      guardians,
      notes,
    });
  });
  return { kind: "students", students, problems };
}

function readLedger(rows: readonly string[][]): OldFile {
  const header = rows[0]!.map((h) => tidy(h));
  const keys = header.map(headerKey);
  const admAt = keys.indexOf("adm no");
  const nameAt = keys.indexOf("student name");
  const classAt = keys.indexOf("class level");
  const billedAt = keys.indexOf("grand total billed");
  const balanceAt = keys.indexOf("total balance");
  const items: { name: string; at: number }[] = [];
  header.forEach((h, i) => {
    const m = /^(.*)\s\(Billed\)$/i.exec(h);
    if (m) items.push({ name: tidy(m[1]!), at: i });
  });
  const problems: FileProblem[] = [];
  const out: OldLedgerRow[] = [];
  const seen = new Set<string>();
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const admissionNo = (cells[admAt] ?? "").trim();
    if (!admissionNo) return; // a totals row
    if (seen.has(admissionNo.toLowerCase())) {
      problems.push({ line, message: `Admission number ${admissionNo} is in the ledger twice: only the first is read.` });
      return;
    }
    seen.add(admissionNo.toLowerCase());
    const billed = new Map<string, number>();
    let sum = 0;
    for (const it of items) {
      const c = moneyCents(cells[it.at] ?? "");
      if (c == null || Number.isNaN(c)) continue;
      if (c > 0) billed.set(it.name, c);
      sum += c;
    }
    const total = billedAt >= 0 ? moneyCents(cells[billedAt] ?? "") : null;
    const balance = balanceAt >= 0 ? moneyCents(cells[balanceAt] ?? "") : null;
    out.push({
      line,
      admissionNo,
      name: tidy(cells[nameAt] ?? ""),
      classLevel: tidy(cells[classAt] ?? ""),
      billed,
      totalBilledCents: total != null && !Number.isNaN(total) ? total : sum,
      totalBalanceCents: balance != null && !Number.isNaN(balance) ? balance : total != null && !Number.isNaN(total) ? total : sum,
    });
  });
  return { kind: "ledger", ledger: { items: items.map((i) => i.name), rows: out }, problems };
}

/** The trip a "Way" cell or a ledger transport column names: "Both Ways" / "Two Way" -> two_way, "One Way" -> one_way. */
export function tripOf(raw: string): Trip | null {
  const v = raw.toLowerCase();
  if (/\b(both|two)\b/.test(v)) return "two_way";
  if (/\bone\b/.test(v)) return "one_way";
  return null;
}

function readTransport(rows: readonly string[][]): OldFile {
  const keys = rows[0]!.map(headerKey);
  const admAt = transportAdmissionAt(keys);
  const nameAt = keys.indexOf("student name");
  const stageAt = keys.indexOf("route / stage");
  const wayAt = keys.indexOf("way");
  const priceAt = keys.indexOf("invoiced");
  const problems: FileProblem[] = [];
  const riders: OldRider[] = [];
  const seen = new Set<string>();
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const admissionNo = (cells[admAt] ?? "").trim();
    const stage = tidy(cells[stageAt] ?? "");
    if (!admissionNo || /total/i.test(admissionNo) || !stage) return; // the totals row
    const trip = tripOf(cells[wayAt] ?? "");
    if (!trip) {
      problems.push({ line, message: `Way "${cells[wayAt] ?? ""}" is neither one way nor both ways: the rider is left out.` });
      return;
    }
    if (seen.has(admissionNo.toLowerCase())) {
      problems.push({ line, message: `Admission number ${admissionNo} is in the transport report twice: only the first is read.` });
      return;
    }
    seen.add(admissionNo.toLowerCase());
    const price = priceAt >= 0 ? moneyCents(cells[priceAt] ?? "") : null;
    riders.push({ line, admissionNo, name: tidy(cells[nameAt] ?? ""), stage, trip, priceCents: price != null && !Number.isNaN(price) ? price : null });
  });
  return { kind: "transport", riders, problems };
}

/** A ledger item that is a bus charge: "<stage> - Two Way Charge" / "<stage> - One Way Charge". */
export function ledgerTransportItem(item: string): { stage: string; trip: Trip } | null {
  const m = /^(.*\S)\s*-\s*(Two|One)\s+Way\s+Charge$/i.exec(item);
  if (!m) return null;
  return { stage: tidy(m[1]!), trip: m[2]!.toLowerCase() === "two" ? "two_way" : "one_way" };
}

/** The riders a ledger shows (its bus charge columns), for when no transport report was chosen. */
export function ridersFromLedger(ledger: OldLedger): OldRider[] {
  const out: OldRider[] = [];
  for (const row of ledger.rows) {
    for (const [item, cents] of row.billed) {
      const t = ledgerTransportItem(item);
      if (!t) continue;
      out.push({ line: row.line, admissionNo: row.admissionNo, name: row.name, stage: t.stage, trip: t.trip, priceCents: cents });
      break;
    }
  }
  return out;
}

/**
 * A stage or a fare band's areas as they are compared: upper case, the areas in alphabetical order, quotes of any kind as one ("CHIEF"S CAMP"
 * and "CHIEF'S CAMP" are the same), so the old system's stage finds the band whose areas were typed from the same fee sheet.
 */
export function stageKey(text: string): string {
  return text
    .toUpperCase()
    .replace(/[\u2018\u2019\u201C\u201D"`]/g, "'")
    .split(/[,;]/)
    .map((a) => a.replace(/\s+/g, " ").trim())
    .filter((a) => a !== "")
    .sort()
    .join(",");
}
