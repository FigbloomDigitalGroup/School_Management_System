import { LEARNER_UPDATES_MAX_CHANGES, toCsv, type ImportLearnerRow } from "@figbloom/shared";
import { classKey } from "../studentImport";
import {
  ledgerTransportItem, ridersFromLedger, stageKey, type OldLedger, type OldRider, type OldStudent, type Trip,
} from "./oldSystemFiles";

/**
 * What the old system's files would put where in Figbloom (docs/OLD-SYSTEM-IMPORT.md). The files are read once (oldSystemFiles.ts); this
 * turns them into the four imports Figbloom already has, one step each, in this order, because each needs the one before:
 *
 *  1. learners: the current learners not in the school yet (Add learners import: admission no, name, gender, date of birth, day/boarder, class);
 *  2. parents and guardians of every current learner who is in the school (Import guardians from CSV);
 *  3. bus, activities and details of learners who are in the school (Update learners from CSV): the stage of each rider goes to the route
 *     and stop the office matched it to, the ticked ledger items to the activity of that name, and religion and date of birth only where
 *     the school has none;
 *  4. balances: what each current learner owed BEFORE this term's invoice (their balance minus this term's ledger balance), as an
 *     opening-balance charge (Fees > Import arrears). A learner in credit is listed, not brought in: Figbloom holds no credit.
 *
 * The owner's rules (Dec 22): learners who have left and alumni are skipped; Figbloom bills this term itself, so the ledger gives only
 * activities and bus; a stage is matched once to a route and stop; only Ballet, Karate and Skating are activities for Lite View (the page
 * offers the ledger items that name a Figbloom activity and are billed to fewer than half the learners, so French and Coding are not ticked).
 */

/** The contact rules of the API (apps/api/src/modules/directory/contact.ts): a row the API would refuse is not sent. */
const PHONE_RE = /^[0-9+()-][0-9+()\-\s]{3,30}[0-9+()-]$/;
const EMAIL_RE = /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

/**
 * An e-mail the old system made up for a parent who gave none: a name, a dash and a family number ("grace.wanjiku-203@school.example",
 * "peter-5412046@gmail.com"). Such an address belongs to nobody in the family (or to a stranger), so it is left out unless the office asks.
 */
export function madeUpEmail(email: string): boolean {
  return /-\d+@/.test(email);
}

/** A name the old system put in for a parent it did not know ("Parent2 Parent2", "Hussein Parent2", "Faith Father"). Imported, but listed. */
export function placeholderName(name: string): boolean {
  return /\bparent\s*\d\b|^parent\d*\b|\b(father|mother)$/i.test(name) || !/\s/.test(name.trim());
}

/** A learner the school has now (the active roster). */
export interface SchoolLearner {
  id: string;
  admissionNo: string;
  classId: string | null;
  religion: string | null;
  dateOfBirth: string | null;
}

export interface SchoolNow {
  learners: readonly SchoolLearner[];
  /** classKey(class name) -> id, this academic year's classes (studentImport.buildClassIndex). */
  classIdByName: ReadonlyMap<string, string>;
  /** The school's activities, by name. */
  activityNames: readonly string[];
}

export interface OldFiles {
  students?: OldStudent[];
  ledger?: OldLedger;
  riders?: OldRider[];
}

export interface Choices {
  /** stageKey(stage) -> the route and stop it was matched to (names, as the Update learners import reads them). */
  stageStops: ReadonlyMap<string, { route: string; stop: string }>;
  /** The ledger items ticked as activities (their names as the ledger writes them). */
  activityItems: ReadonlySet<string>;
  /** Keep the e-mails the old system made up (`madeUpEmail`). Off unless the office asks. */
  keepMadeUpEmails: boolean;
}

const admKey = (a: string) => a.trim().toLowerCase();

function current(files: OldFiles): OldStudent[] {
  return (files.students ?? []).filter((s) => s.status === "current");
}

// ---------------------------------------------------------------- what the files hold

export interface SkippedSummary {
  left: number;
  alumni: number;
  other: number;
}

export function skippedLearners(files: OldFiles): SkippedSummary {
  const out = { left: 0, alumni: 0, other: 0 };
  for (const s of files.students ?? []) if (s.status !== "current") out[s.status]++;
  return out;
}

// ---------------------------------------------------------------- 1. learners

export interface LearnerProblem {
  line: number;
  admissionNo: string;
  message: string;
}

export interface LearnersStep {
  toAdd: ImportLearnerRow[];
  alreadyIn: number;
  problems: LearnerProblem[];
  /** Classes the file names that the school does not have this year, with how many learners are in each. */
  missingClasses: { name: string; learners: number }[];
}

/**
 * The school's class a class name of the file is: by its whole name ("Grade 3 ." finds Grade 3), else by the short name in brackets at its
 * end ("Pre-Primary 1 (PP1) ." finds PP1: the old system's .xlsx export writes the long name, its CSV the short one).
 */
export function classOf(name: string, classIdByName: ReadonlyMap<string, string>): string | undefined {
  const whole = classIdByName.get(classKey(name));
  if (whole) return whole;
  const short = /\(([^()]+)\)[\s.]*$/.exec(name)?.[1];
  return short ? classIdByName.get(classKey(short)) : undefined;
}

export function learnersStep(files: OldFiles, school: SchoolNow): LearnersStep {
  const inSchool = new Set(school.learners.map((l) => admKey(l.admissionNo)));
  const toAdd: ImportLearnerRow[] = [];
  const problems: LearnerProblem[] = [];
  const missing = new Map<string, number>();
  let alreadyIn = 0;
  for (const s of current(files)) {
    if (inSchool.has(admKey(s.admissionNo))) {
      alreadyIn++;
      continue;
    }
    const why: string[] = [];
    if (!s.fullName) why.push("no name");
    if (!s.gender) why.push("no gender (male or female)");
    const classId = s.className ? classOf(s.className, school.classIdByName) : undefined;
    if (!s.className) why.push("no class");
    else if (!classId) {
      const name = s.className.replace(/[\s.]+$/, "");
      missing.set(name, (missing.get(name) ?? 0) + 1);
      why.push(`class "${name}" is not one of this year's classes`);
    }
    if (why.length > 0 || !s.gender || !classId) {
      problems.push({ line: s.line, admissionNo: s.admissionNo, message: `${s.fullName || s.admissionNo}: ${why.join("; ")}.` });
      continue;
    }
    toAdd.push({ line: s.line, admissionNo: s.admissionNo, fullName: s.fullName, gender: s.gender, dateOfBirth: s.dateOfBirth, boarding: s.boarding, classId });
  }
  return {
    toAdd,
    alreadyIn,
    problems,
    missingClasses: [...missing].map(([name, learners]) => ({ name, learners })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
  };
}

// ---------------------------------------------------------------- 2. parents and guardians

export interface GuardianRow {
  /** The learner's line in the students file. */
  line: number;
  admissionNo: string;
  guardianName: string;
  relationship: "mother" | "father" | "guardian";
  phone: string;
  email: string;
}

export interface GuardiansStep {
  rows: GuardianRow[];
  /** Guardians of current learners not in the school yet (step 1 first). */
  waitingForLearners: number;
  madeUpEmailsLeftOut: number;
  madeUpEmailsKept: number;
  badEmailsLeftOut: number;
  badPhonesLeftOut: number;
  /** Relations other than mother/father/guardian ("brother") and blanks, sent as "guardian". */
  relationsAsGuardian: number;
  placeholderNames: string[];
  /** The same name for more than one learner with no phone and no e-mail: the import cannot tell it is one person, so each learner gets their own. */
  noContactRepeats: { name: string; learners: number }[];
}

export function guardiansStep(files: OldFiles, school: SchoolNow, choices: Pick<Choices, "keepMadeUpEmails">): GuardiansStep {
  const inSchool = new Set(school.learners.map((l) => admKey(l.admissionNo)));
  const rows: GuardianRow[] = [];
  let waiting = 0;
  let madeUpLeft = 0;
  let madeUpKept = 0;
  let badEmail = 0;
  let badPhone = 0;
  let asGuardian = 0;
  const placeholders = new Set<string>();
  const noContact = new Map<string, Set<string>>();
  for (const s of current(files)) {
    if (!inSchool.has(admKey(s.admissionNo))) {
      waiting += s.guardians.length;
      continue;
    }
    for (const g of s.guardians) {
      let email = g.email ?? "";
      if (email && madeUpEmail(email)) {
        if (choices.keepMadeUpEmails && EMAIL_RE.test(email)) madeUpKept++;
        else {
          madeUpLeft++;
          email = "";
        }
      }
      if (email && !EMAIL_RE.test(email)) {
        badEmail++;
        email = "";
      }
      let phone = g.phone ?? "";
      if (phone && !PHONE_RE.test(phone)) {
        badPhone++;
        phone = "";
      }
      if (g.relationAsWritten !== null || g.relationship === "guardian") asGuardian++;
      if (placeholderName(g.name)) placeholders.add(g.name);
      if (!phone && !email) {
        const key = g.name.toLowerCase();
        const set = noContact.get(key) ?? new Set<string>();
        set.add(admKey(s.admissionNo));
        noContact.set(key, set);
      }
      rows.push({ line: s.line, admissionNo: s.admissionNo, guardianName: g.name, relationship: g.relationship, phone, email });
    }
  }
  const names = new Map(rows.map((r) => [r.guardianName.toLowerCase(), r.guardianName]));
  return {
    rows,
    waitingForLearners: waiting,
    madeUpEmailsLeftOut: madeUpLeft,
    madeUpEmailsKept: madeUpKept,
    badEmailsLeftOut: badEmail,
    badPhonesLeftOut: badPhone,
    relationsAsGuardian: asGuardian,
    placeholderNames: [...placeholders].sort(),
    noContactRepeats: [...noContact]
      .filter(([, l]) => l.size > 1)
      .map(([k, l]) => ({ name: names.get(k) ?? k, learners: l.size }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** The guardian file the Import guardians API reads; row n of `rows` is line n + 2. */
export function guardiansCsv(rows: readonly GuardianRow[]): string {
  return toCsv(["admission_no", "guardian_name", "relationship", "phone", "email"], rows.map((r) => [r.admissionNo, r.guardianName, r.relationship, r.phone, r.email]));
}

// ---------------------------------------------------------------- 3. bus, activities and details

export interface StageSummary {
  stage: string;
  key: string;
  riders: number;
  twoWay: number;
  oneWay: number;
  /** What the old system charged a term, by trip (the most common amount). */
  oldPriceCents: Partial<Record<Trip, number>>;
}

/** The riders to place: the transport report's, or the ledger's bus charges when no report was chosen. */
export function ridersOf(files: OldFiles): OldRider[] {
  if (files.riders) return files.riders;
  return files.ledger ? ridersFromLedger(files.ledger) : [];
}

export function stageSummaries(files: OldFiles): StageSummary[] {
  const currentAdm = files.students ? new Set(current(files).map((s) => admKey(s.admissionNo))) : null;
  const byKey = new Map<string, { s: StageSummary; prices: Record<Trip, Map<number, number>> }>();
  for (const r of ridersOf(files)) {
    if (currentAdm && !currentAdm.has(admKey(r.admissionNo))) continue;
    const key = stageKey(r.stage);
    let e = byKey.get(key);
    if (!e) {
      e = { s: { stage: r.stage, key, riders: 0, twoWay: 0, oneWay: 0, oldPriceCents: {} }, prices: { two_way: new Map(), one_way: new Map() } };
      byKey.set(key, e);
    }
    e.s.riders++;
    if (r.trip === "two_way") e.s.twoWay++;
    else e.s.oneWay++;
    if (r.priceCents != null) e.prices[r.trip].set(r.priceCents, (e.prices[r.trip].get(r.priceCents) ?? 0) + 1);
  }
  return [...byKey.values()]
    .map(({ s, prices }) => {
      for (const trip of ["two_way", "one_way"] as const) {
        const top = [...prices[trip]].sort((a, b) => b[1] - a[1])[0];
        if (top) s.oldPriceCents[trip] = top[0];
      }
      return s;
    })
    .sort((a, b) => b.riders - a.riders || a.stage.localeCompare(b.stage));
}

export interface ActivityItem {
  /** The ledger item, as the ledger names it. */
  item: string;
  learners: number;
  /** The school's activity of that name, or null when it has none. */
  activity: string | null;
  /** Ticked when nothing was chosen yet: it names an activity and fewer than half the ledger's learners take it. */
  suggested: boolean;
}

/** The ledger items that could be activities: not a bus charge, billed to someone, with the school's activity of that name if it has one. */
export function activityItems(ledger: OldLedger | undefined, school: Pick<SchoolNow, "activityNames">): ActivityItem[] {
  if (!ledger) return [];
  const byKey = new Map<string, string | null>();
  for (const name of school.activityNames) {
    const k = classKey(name);
    byKey.set(k, byKey.has(k) && byKey.get(k) !== name ? null : name); // two activities of one name: neither is picked
  }
  const counts = new Map<string, number>();
  for (const row of ledger.rows) for (const item of row.billed.keys()) counts.set(item, (counts.get(item) ?? 0) + 1);
  const half = ledger.rows.length / 2;
  return ledger.items
    .filter((item) => !ledgerTransportItem(item) && (counts.get(item) ?? 0) > 0)
    .map((item) => {
      const activity = byKey.get(classKey(item)) ?? null;
      const learners = counts.get(item) ?? 0;
      return { item, learners, activity, suggested: activity !== null && learners < half };
    })
    .sort((a, b) => Number(b.activity !== null) - Number(a.activity !== null) || a.item.localeCompare(b.item));
}

export interface UpdateRow {
  line: number;
  admissionNo: string;
  religion?: string;
  dateOfBirth?: string;
  route?: string;
  stop?: string;
  trip?: Trip;
  activities?: string[];
}

export interface UpdatesStep {
  rows: UpdateRow[];
  /** Current learners with something to bring in who are not in the school yet (step 1 first). */
  waitingForLearners: number;
  ridersPlaced: number;
  /** Riders whose stage is not matched to a stop yet. */
  ridersUnmatched: number;
  activitiesAdded: number;
  religionsFilled: number;
  datesOfBirthFilled: number;
}

export function updatesStep(files: OldFiles, school: SchoolNow, choices: Pick<Choices, "stageStops" | "activityItems">): UpdatesStep {
  const learners = new Map(school.learners.map((l) => [admKey(l.admissionNo), l]));
  const currentStudents = current(files);
  const currentAdm = files.students ? new Set(currentStudents.map((s) => admKey(s.admissionNo))) : null;
  const items = activityItems(files.ledger, school);
  const activityOf = new Map(items.filter((i) => i.activity && choices.activityItems.has(i.item)).map((i) => [i.item, i.activity!]));

  const rows = new Map<string, UpdateRow>();
  const waiting = new Set<string>();
  const rowOf = (adm: string, line: number): UpdateRow | null => {
    const key = admKey(adm);
    if (currentAdm && !currentAdm.has(key)) return null; // a leaver: skipped
    const l = learners.get(key);
    if (!l) {
      waiting.add(key);
      return null;
    }
    let r = rows.get(key);
    if (!r) {
      r = { line, admissionNo: l.admissionNo };
      rows.set(key, r);
    }
    return r;
  };

  let religions = 0;
  let dobs = 0;
  for (const s of currentStudents) {
    const l = learners.get(admKey(s.admissionNo));
    const religion = s.religion && !l?.religion ? s.religion : undefined;
    const dob = s.dateOfBirth && l && !l.dateOfBirth ? s.dateOfBirth : undefined;
    if (!religion && !dob) continue;
    const r = rowOf(s.admissionNo, s.line);
    if (!r) continue;
    if (religion) {
      r.religion = religion;
      religions++;
    }
    if (dob) {
      r.dateOfBirth = dob;
      dobs++;
    }
  }

  let placed = 0;
  let unmatched = 0;
  for (const rider of ridersOf(files)) {
    if (currentAdm && !currentAdm.has(admKey(rider.admissionNo))) continue;
    const stop = choices.stageStops.get(stageKey(rider.stage));
    if (!stop) {
      unmatched++;
      continue;
    }
    const r = rowOf(rider.admissionNo, rider.line);
    if (!r) continue;
    r.route = stop.route;
    r.stop = stop.stop;
    r.trip = rider.trip;
    placed++;
  }

  let added = 0;
  for (const row of files.ledger?.rows ?? []) {
    const names = [...row.billed.keys()].map((i) => activityOf.get(i)).filter((n): n is string => !!n);
    if (names.length === 0) continue;
    const r = rowOf(row.admissionNo, row.line);
    if (!r) continue;
    r.activities = [...new Set(names)];
    added += r.activities.length;
  }

  return {
    rows: [...rows.values()].sort((a, b) => a.line - b.line),
    waitingForLearners: waiting.size,
    ridersPlaced: placed,
    ridersUnmatched: unmatched,
    activitiesAdded: added,
    religionsFilled: religions,
    datesOfBirthFilled: dobs,
  };
}

/**
 * The file the Update learners API reads; row n of `rows` is line n + 2. Only the columns some row uses are written, because each group
 * of columns needs its own permission (a file with no bus columns does not ask for the Transport right).
 */
export function updatesCsv(rows: readonly UpdateRow[]): string {
  const all: { name: string; get: (r: UpdateRow) => string }[] = [
    { name: "religion", get: (r) => r.religion ?? "" },
    { name: "date_of_birth", get: (r) => r.dateOfBirth ?? "" },
    { name: "route", get: (r) => r.route ?? "" },
    { name: "stop", get: (r) => r.stop ?? "" },
    { name: "trip", get: (r) => r.trip ?? "" },
    { name: "activities", get: (r) => (r.activities ?? []).join(";") },
  ];
  const cols = all.filter((c) => rows.some((r) => c.get(r) !== ""));
  return toCsv(["admission_no", ...cols.map((c) => c.name)], rows.map((r) => [r.admissionNo, ...cols.map((c) => c.get(r))]));
}

/**
 * What one part of the update file holds: the API's limits, 1,000 rows and 500 changes (a learner's details, a bus, each activity added).
 * The API saves a file's changes one after another inside one request (the old-system files' 396 changes took about 60 s on a local
 * stack), so it takes at most 500 a file to stay inside the 120 s a request may take.
 */
export const UPDATE_FILE_ROWS = 1_000;
export const UPDATE_FILE_CHANGES = LEARNER_UPDATES_MAX_CHANGES;

/** The most changes a row can make, as the API counts them: its details (religion and date of birth together are one), its bus, each activity. */
export function changesOf(r: UpdateRow): number {
  return (r.religion || r.dateOfBirth ? 1 : 0) + (r.route ? 1 : 0) + (r.activities?.length ?? 0);
}

/**
 * `rows` cut, in order, into files the API takes one at a time: at most `maxRows` rows and `maxChanges` changes each. A row is counted at
 * the most it can change (the API counts only what really changes), so no part is ever refused as too big.
 */
export function updateParts(rows: readonly UpdateRow[], maxRows = UPDATE_FILE_ROWS, maxChanges = UPDATE_FILE_CHANGES): UpdateRow[][] {
  const parts: UpdateRow[][] = [];
  let part: UpdateRow[] = [];
  let changes = 0;
  for (const r of rows) {
    const c = changesOf(r);
    if (part.length > 0 && (part.length >= maxRows || changes + c > maxChanges)) {
      parts.push(part);
      part = [];
      changes = 0;
    }
    part.push(r);
    changes += c;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

// ---------------------------------------------------------------- 4. balances

export interface BalanceItem {
  line: number;
  admissionNo: string;
  name: string;
  cents: number;
}

export interface BalancesStep {
  /** Needs both the students file (the whole balance) and the ledger (this term's part of it). */
  available: boolean;
  items: BalanceItem[];
  totalCents: number;
  /** Learners whose balance is less than this term's invoice: in credit, which Figbloom cannot hold. */
  credits: BalanceItem[];
  /** Current learners with a balance who are not in the ledger: their older balance cannot be worked out. */
  notInLedger: BalanceItem[];
  waitingForLearners: number;
}

export function balancesStep(files: OldFiles, school: SchoolNow): BalancesStep {
  const empty: BalancesStep = { available: false, items: [], totalCents: 0, credits: [], notInLedger: [], waitingForLearners: 0 };
  if (!files.students || !files.ledger) return empty;
  const ledger = new Map(files.ledger.rows.map((r) => [admKey(r.admissionNo), r]));
  const inSchool = new Set(school.learners.map((l) => admKey(l.admissionNo)));
  const out: BalancesStep = { ...empty, available: true };
  for (const s of current(files)) {
    if (s.balanceCents == null) continue;
    const row = ledger.get(admKey(s.admissionNo));
    const item = (cents: number): BalanceItem => ({ line: s.line, admissionNo: s.admissionNo, name: s.fullName, cents });
    if (!row) {
      if (s.balanceCents > 0) out.notInLedger.push(item(s.balanceCents));
      continue;
    }
    const older = s.balanceCents - row.totalBalanceCents;
    if (older < 0) out.credits.push(item(-older));
    else if (older > 0) {
      if (!inSchool.has(admKey(s.admissionNo))) out.waitingForLearners++;
      else out.items.push(item(older));
    }
  }
  out.totalCents = out.items.reduce((sum, i) => sum + i.cents, 0);
  return out;
}

/** The reason written on each opening-balance charge. The page also uses it to see who already has one, so the same file never charges twice. */
export const OLD_BALANCE_REASON = "Balance brought forward from the old system";
