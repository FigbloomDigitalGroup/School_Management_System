import { createHash } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { AppError, conflict, forbidden, notFound, validationError } from "../../http/errors.js";
import { assignLearnerToClass } from "../academics/structure.js";
import { addMember } from "../activities/activities.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { allocateLearnerToHouse } from "../directory/boardingAllocations.js";
import { hasFormulaTrigger, updateLearner, validateLearnerFields } from "../directory/learners.js";
import { schoolToday } from "../tenancy/schoolClock.js";
import { assignLearnerTransport } from "../transport/transport.js";
import { MAX_IMPORT_ROWS, MAX_PREVIEW_ERRORS, MAX_SAMPLE_VALID, parseRfc4180Csv } from "./learnersCsv.js";

/**
 * Learner updates CSV import: one row is one learner ALREADY in the school, found by admission number, and what the file says about them.
 * See docs/LEARNER-UPDATES-CSV-IMPORT.md for the owner's rules. In short:
 *
 * - A blank cell leaves that detail as it is. An import never clears a value.
 * - It only fills gaps and adds: class and boarding house are given only to a learner who has none (a different class that academic year, or
 *   a different house, is a notice and left as it is), activities are only ever added, and a bus route, stop and trip are simply set.
 * - A bus route, stop, activity, class or house that is not in the school is a row error: the import never creates one.
 * - Health information is not imported.
 * - Preview checks the whole file and changes nothing but the batch; apply works the plan out again against the school's records as they
 *   are now, and refuses (409) when it differs from what was previewed.
 * - Every change goes through the same write function the screens use, so each keeps its own rules and its own audit event.
 */

export type LearnerUpdateGroup = "details" | "class" | "bus" | "activities" | "house";
export const LEARNER_UPDATE_GROUPS: readonly LearnerUpdateGroup[] = ["details", "class", "bus", "activities", "house"];

const DETAIL_COLUMNS = [
  "full_name",
  "gender",
  "date_of_birth",
  "boarding",
  "new_admission",
  "home_address",
  "home_landmark",
  "home_lat",
  "home_lng",
  "birth_cert_no",
  "upi_no",
  "nationality",
  "religion",
  "previous_school",
] as const;

const GROUP_COLUMNS: Record<LearnerUpdateGroup, readonly string[]> = {
  details: DETAIL_COLUMNS,
  class: ["class"],
  bus: ["route", "stop", "trip"],
  activities: ["activities"],
  house: ["house", "bed"],
};

/** What each group of columns needs besides `resource.import.write` and `resource.learner.read`: the permissions its own screens need. */
const GROUP_PERMISSIONS: Record<LearnerUpdateGroup, readonly string[]> = {
  details: ["resource.learner.write"],
  class: ["resource.academics.write"],
  bus: ["resource.transport.write", "resource.transport.read"],
  activities: ["resource.activity.write", "resource.activity.read"],
  house: ["resource.learner.write"],
};

/**
 * The most writes one file may make. Every change goes through a screen's own write function (each with its own checks and audit event),
 * one after another in one transaction, so the apply takes time in proportion to the writes, not the rows. Measured locally: about
 * 20-25 ms a write in the API test harness (41 s for 2,000), but about 150 ms a write on a full local stack applying a real school's file
 * (396 changes in about 60 s, Dec 22). The web client waits 120 s for the apply and the load balancer's idle timeout is 120 s, so 500
 * writes (about 75 s at the slower rate) keeps a margin. Production timing has not been measured. A write is: a learner's details (however
 * many fields), a class placement, a bus assignment, each activity added, a house allocation.
 */
export const MAX_WRITES_PER_FILE = 500;

function writesOf(p: { patch: LearnerUpdateDetails; placeInClass: unknown; setBus: unknown; addActivities: readonly unknown[]; allocateHouse: unknown }): number {
  return (Object.keys(p.patch).length > 0 ? 1 : 0) + (p.placeInClass ? 1 : 0) + (p.setBus ? 1 : 0) + p.addActivities.length + (p.allocateHouse ? 1 : 0);
}

function tooManyWrites(writes: number): string {
  return `This file would make ${writes.toLocaleString("en-US")} changes; one file can make at most ${MAX_WRITES_PER_FILE.toLocaleString("en-US")}. Split it into smaller files (for example one per class, or fewer columns per file) and import them one after another.`;
}

export function permissionsForGroups(groups: readonly LearnerUpdateGroup[]): string[] {
  const codes = new Set<string>();
  for (const g of groups) for (const c of GROUP_PERMISSIONS[g] ?? []) codes.add(c);
  return [...codes];
}

/** Health columns the old import took and this one does not: named in the refusal so nobody wonders why the file was turned away. */
const HEALTH_COLUMNS = new Set([
  "allergies",
  "medical_conditions",
  "blood_group",
  "medications",
  "doctor_name",
  "doctor_phone",
  "emergency_contact_name",
  "emergency_contact_phone",
  "health_consent_signed_by",
  "health_consent_date",
]);

const ALLOWED_HEADERS = new Set<string>(["admission_no", ...LEARNER_UPDATE_GROUPS.flatMap((g) => GROUP_COLUMNS[g])]);

/** Longest value of each free-text detail: the same limits as `PatchLearnerSchema` (routes/learners.ts). */
const TEXT_LIMITS = {
  home_address: 300,
  home_landmark: 200,
  birth_cert_no: 30,
  upi_no: 20,
  nationality: 80,
  religion: 80,
  previous_school: 160,
} as const;
type TextDetail = keyof typeof TEXT_LIMITS;
const UPPERCASED: ReadonlySet<string> = new Set(["birth_cert_no", "upi_no"]);

export interface LearnerUpdateDetails {
  full_name?: string;
  gender?: "male" | "female";
  date_of_birth?: string;
  boarding?: boolean;
  new_admission?: boolean;
  home_address?: string;
  home_landmark?: string;
  home_lat?: number;
  home_lng?: number;
  birth_cert_no?: string;
  upi_no?: string;
  nationality?: string;
  religion?: string;
  previous_school?: string;
}

export type LearnerUpdateTrip = "two_way" | "one_way";

/** One valid row of the file, as it is kept for the apply. Only the columns the row has a value for are present. */
export interface LearnerUpdateRow {
  line: number;
  admission_no: string;
  details?: LearnerUpdateDetails;
  class?: string;
  route?: string;
  stop?: string;
  trip?: LearnerUpdateTrip;
  activities?: string[];
  house?: string;
  bed?: string;
}

export interface LearnerUpdateMessage {
  line: number;
  message: string;
}

export interface LearnerUpdatesSummary {
  /** Learners something would be written for (a learner with several changes counts once). */
  learners_changed: number;
  /** Valid rows that change nothing: every value is already what the school has. */
  unchanged_rows: number;
  /** Learners whose own details (name, home, birth certificate...) would change. */
  details_changed: number;
  class_placed: number;
  bus_set: number;
  activities_added: number;
  houses_allocated: number;
}

export interface LearnerUpdatesSample {
  line: number;
  admission_no: string;
  full_name: string;
  changes: string[];
}

export interface LearnerUpdatesPreview {
  import_id: string;
  row_count: number;
  valid_count: number;
  error_count: number;
  errors_truncated: boolean;
  errors: LearnerUpdateMessage[];
  notices_truncated: boolean;
  /** Things worth knowing that do not stop the import. A notice on line 0 is about the whole file. */
  notices: LearnerUpdateMessage[];
  groups: LearnerUpdateGroup[];
  summary: LearnerUpdatesSummary;
  /** Up to 20 rows that change something, in file order. */
  sample: LearnerUpdatesSample[];
}

export interface LearnerUpdatesApplyResult extends LearnerUpdatesSummary {
  import_id: string;
  replayed?: boolean;
}

/** Checks the permissions the file's groups need (the route supplies it: it holds the caller's authorization). */
export type RequireGroupRights = (groups: readonly LearnerUpdateGroup[]) => Promise<void>;

// ---------------------------------------------------------------- reading the file

type RawCells = Record<string, string>;

function parseCoordinate(text: string): number | null {
  return /^[+-]?(\d+(\.\d+)?|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : null;
}

function parseTrip(text: string): LearnerUpdateTrip | null {
  const t = text.trim().toLowerCase().replace(/[\s_-]+/g, "_");
  return t === "two_way" || t === "one_way" ? t : null;
}

/** One validation contract for preview and apply: the same checks, the same words. */
function validateUpdateRow(raw: RawCells, today: string): { messages: string[]; value?: Omit<LearnerUpdateRow, "line"> } {
  const messages: string[] = [];
  const cell = (k: string): string => (raw[k] ?? "").trim();
  if (Object.values(raw).some((v) => v.includes("\0"))) messages.push("NUL characters are not allowed");

  const admission_no = cell("admission_no");
  if (!admission_no) messages.push("admission_no is required");
  else if ([...admission_no].length > 32) messages.push("admission_no is too long");

  // Details. The shared learner contract judges name, gender, date of birth and the two ticks; a blank cell is given a stand-in that passes,
  // because a blank cell means "leave it".
  const details: LearnerUpdateDetails = {};
  const checked = validateLearnerFields({
    admission_no: "x",
    full_name: cell("full_name") ? (raw.full_name ?? "") : "x",
    gender: cell("gender") || "male",
    date_of_birth: cell("date_of_birth") || null,
    boarding: cell("boarding"),
    new_admission: cell("new_admission"),
    today,
  });
  if (!checked.valid || !checked.value) {
    messages.push(...checked.messages);
  } else {
    if (cell("full_name")) details.full_name = checked.value.full_name;
    if (cell("gender")) details.gender = checked.value.gender;
    if (cell("date_of_birth") && checked.value.date_of_birth) details.date_of_birth = checked.value.date_of_birth;
    if (cell("boarding")) details.boarding = checked.value.boarding;
    if (cell("new_admission")) details.new_admission = checked.value.new_admission;
  }
  for (const col of Object.keys(TEXT_LIMITS) as TextDetail[]) {
    const text = UPPERCASED.has(col) ? cell(col).toUpperCase() : cell(col);
    if (!text) continue;
    if (text.length > TEXT_LIMITS[col]) messages.push(`${col} is too long (at most ${TEXT_LIMITS[col]} characters)`);
    else if (hasFormulaTrigger(raw[col] ?? "")) messages.push(`${col} cannot start with a formula character`);
    else details[col] = text;
  }
  const latText = cell("home_lat");
  const lngText = cell("home_lng");
  if (latText || lngText) {
    const lat = latText ? parseCoordinate(latText) : null;
    const lng = lngText ? parseCoordinate(lngText) : null;
    if (!latText || !lngText) messages.push("home_lat and home_lng must be given together");
    else if (lat === null || Math.abs(lat) > 90) messages.push("home_lat must be a number between -90 and 90");
    else if (lng === null || Math.abs(lng) > 180) messages.push("home_lng must be a number between -180 and 180");
    else {
      details.home_lat = lat;
      details.home_lng = lng;
    }
  }

  // Bus: a rider needs a stop (the billing run prices the stop), so route and stop come together, and trip needs both.
  const route = cell("route");
  const stop = cell("stop");
  const tripText = cell("trip");
  let trip: LearnerUpdateTrip | undefined;
  if (route && !stop) messages.push("route is given without a stop: a rider needs both a route and a stop");
  else if (stop && !route) messages.push("stop is given without a route: a rider needs both a route and a stop");
  if (tripText) {
    const t = parseTrip(tripText);
    if (!t) messages.push("trip must be two_way or one_way");
    else if (!route || !stop) messages.push("trip is given without a route and a stop");
    else trip = t;
  }

  const className = cell("class");

  const activities: string[] = [];
  const seenActivities = new Set<string>();
  for (const part of cell("activities").split(";")) {
    const name = part.trim();
    if (!name || seenActivities.has(nameKey(name))) continue;
    seenActivities.add(nameKey(name));
    activities.push(name);
  }

  const house = cell("house");
  const bed = cell("bed");
  if (house && !bed) messages.push("house is given without a bed: a boarder needs both a house and a bed");
  else if (bed && !house) messages.push("bed is given without a house: a boarder needs both a house and a bed");
  if (bed) {
    if (bed.length > 60) messages.push("bed is too long (at most 60 characters)");
    else if (hasFormulaTrigger(raw.bed ?? "")) messages.push("bed cannot start with a formula character");
  }

  if (messages.length > 0) return { messages };
  const value: Omit<LearnerUpdateRow, "line"> = { admission_no };
  if (Object.keys(details).length > 0) value.details = details;
  if (className) value.class = className;
  if (route && stop) {
    value.route = route;
    value.stop = stop;
    if (trip) value.trip = trip;
  }
  if (activities.length > 0) value.activities = activities;
  if (house && bed) {
    value.house = house;
    value.bed = bed;
  }
  return { messages, value };
}

/** A stored row turned back into the cells it came from, so the apply checks it with the very same function as the preview. */
function cellsOfRow(r: LearnerUpdateRow): RawCells {
  const d = r.details ?? {};
  const text = (v: string | number | boolean | undefined): string => (v === undefined ? "" : typeof v === "boolean" ? (v ? "yes" : "no") : String(v));
  return {
    admission_no: r.admission_no ?? "",
    full_name: text(d.full_name),
    gender: text(d.gender),
    date_of_birth: text(d.date_of_birth),
    boarding: text(d.boarding),
    new_admission: text(d.new_admission),
    home_address: text(d.home_address),
    home_landmark: text(d.home_landmark),
    home_lat: text(d.home_lat),
    home_lng: text(d.home_lng),
    birth_cert_no: text(d.birth_cert_no),
    upi_no: text(d.upi_no),
    nationality: text(d.nationality),
    religion: text(d.religion),
    previous_school: text(d.previous_school),
    class: r.class ?? "",
    route: r.route ?? "",
    stop: r.stop ?? "",
    trip: r.trip ?? "",
    activities: (r.activities ?? []).join(";"),
    house: r.house ?? "",
    bed: r.bed ?? "",
  };
}

export function parseLearnerUpdatesCsv(
  csv: string,
  today: string,
): { groups: LearnerUpdateGroup[]; rows: LearnerUpdateRow[]; errors: LearnerUpdateMessage[]; totalDataRows: number } {
  const records = parseRfc4180Csv(csv);
  if (records.length < 2) {
    throw validationError("CSV must include a header row and at least one data row");
  }
  const dataRecordCount = records.length - 1;
  if (dataRecordCount > MAX_IMPORT_ROWS) {
    throw validationError(`CSV exceeds maximum row limit of ${MAX_IMPORT_ROWS} rows (found ${dataRecordCount})`);
  }

  const header = records[0]!.fields.map((h) => h.trim().toLowerCase());
  const seen = new Set<string>();
  for (const col of header) {
    if (!col) throw validationError("CSV header contains an empty column name");
    if (seen.has(col)) throw validationError(`CSV header contains duplicate column: ${col}`);
    if (!ALLOWED_HEADERS.has(col)) {
      if (HEALTH_COLUMNS.has(col)) throw validationError(`Unsupported CSV header column: ${col} (health information is not imported)`);
      throw validationError(`Unsupported CSV header column: ${col}`);
    }
    seen.add(col);
  }
  if (!seen.has("admission_no")) throw validationError("CSV header missing required column: admission_no");
  if (seen.size < 2) throw validationError("CSV header needs at least one column besides admission_no");

  const groups = LEARNER_UPDATE_GROUPS.filter((g) => GROUP_COLUMNS[g].some((c) => seen.has(c)));

  const rows: LearnerUpdateRow[] = [];
  const errors: LearnerUpdateMessage[] = [];
  const firstLineOf = new Map<string, number>();
  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    const messages: string[] = [];
    if (rec.fields.length !== header.length) {
      messages.push(`expected ${header.length} columns but found ${rec.fields.length}`);
    }
    const cells: RawCells = {};
    header.forEach((col, k) => {
      cells[col] = rec.fields[k] ?? "";
    });
    const checked = validateUpdateRow(cells, today);
    messages.push(...checked.messages);

    const key = (cells.admission_no ?? "").trim().toLowerCase();
    if (key) {
      const earlier = firstLineOf.get(key);
      if (earlier !== undefined) messages.push(`admission_no ${(cells.admission_no ?? "").trim()} is already on line ${earlier}: list each learner once`);
      else firstLineOf.set(key, rec.line);
    }
    if (messages.length > 0 || !checked.value) {
      errors.push({ line: rec.line, message: messages.join("; ") });
      continue;
    }
    rows.push({ line: rec.line, ...checked.value });
  }
  return { groups, rows, errors, totalDataRows: dataRecordCount };
}

// ---------------------------------------------------------------- matching names

/**
 * The form of a name that is compared: the same as the web's `classKey` (apps/web/src/lib/studentImport.ts): any case, runs of spaces as one, and no
 * stray punctuation at either end ("Grade 3 ." and "grade  3" are both "grade 3"). A name with no letter or digit at all is compared as written.
 * The ends are trimmed by walking in from both sides, so a long run of punctuation cannot make it slow.
 */
export function nameKey(name: string): string {
  const spaced = name.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
  const chars = [...spaced];
  const isWord = (ch: string): boolean => /[\p{L}\p{N}]/u.test(ch);
  let from = 0;
  let to = chars.length;
  while (from < to && !isWord(chars[from]!)) from++;
  while (to > from && !isWord(chars[to - 1]!)) to--;
  return chars.slice(from, to).join("") || spaced;
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const k = keyOf(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/** Items by nameKey. A key that two items share is ambiguous: a row naming it is reported, never placed by a guess. */
function indexByName<T extends { name: string }>(items: readonly T[]): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const item of items) {
    const key = nameKey(item.name);
    const list = index.get(key);
    if (list) list.push(item);
    else index.set(key, [item]);
  }
  return index;
}

// ---------------------------------------------------------------- planning

interface LearnerRecord {
  id: string;
  admission_no: string;
  full_name: string;
  gender: string;
  boarding: boolean;
  new_admission: boolean;
  date_of_birth: string | null;
  home_address: string | null;
  home_landmark: string | null;
  home_lat: number | null;
  home_lng: number | null;
  birth_cert_no: string | null;
  upi_no: string | null;
  nationality: string | null;
  religion: string | null;
  previous_school: string | null;
  active: boolean;
}

const DETAIL_LABELS: Record<keyof LearnerUpdateDetails, string> = {
  full_name: "name",
  gender: "gender",
  date_of_birth: "date of birth",
  boarding: "boarding",
  new_admission: "new admission",
  home_address: "home address",
  home_landmark: "home landmark",
  home_lat: "home location",
  home_lng: "home location",
  birth_cert_no: "birth certificate number",
  upi_no: "UPI number",
  nationality: "nationality",
  religion: "religion",
  previous_school: "previous school",
};

interface RowPlan {
  line: number;
  admission_no: string;
  learnerId: string;
  learnerName: string;
  /** The details that differ from what the school has: exactly what is written. */
  patch: LearnerUpdateDetails;
  placeInClass: { classId: string; className: string } | null;
  setBus: { routeId: string; stopId: string; trip: LearnerUpdateTrip | null; routeName: string; stopName: string; effectiveTrip: LearnerUpdateTrip } | null;
  addActivities: Array<{ id: string; name: string }>;
  allocateHouse: { houseId: string; houseName: string; bed: string } | null;
  /** The plan in plain words, for the preview. */
  changes: string[];
}

export interface LearnerUpdatesPlan {
  errors: LearnerUpdateMessage[];
  notices: LearnerUpdateMessage[];
  summary: LearnerUpdatesSummary;
  rows: RowPlan[];
  /** What the apply would do, as a fingerprint: the apply works the plan out again and refuses when it is not this one. */
  digest: string;
}

function hasChanges(p: RowPlan): boolean {
  return Object.keys(p.patch).length > 0 || p.placeInClass !== null || p.setBus !== null || p.addActivities.length > 0 || p.allocateHouse !== null;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  });
}

const tripWords = (t: LearnerUpdateTrip): string => (t === "one_way" ? "one way" : "two way");

/**
 * Works out, from the rows and the school's records as they are now, what an apply would do, which rows cannot be applied (errors) and what
 * is worth knowing (notices). Pure reading: preview and apply both call it, so they cannot disagree about a row.
 */
export async function planLearnerUpdates(
  tx: Tx,
  tenantId: string,
  rows: readonly LearnerUpdateRow[],
  groups: readonly LearnerUpdateGroup[],
): Promise<LearnerUpdatesPlan> {
  const errors: LearnerUpdateMessage[] = [];
  const notices: LearnerUpdateMessage[] = [];
  const has = (g: LearnerUpdateGroup): boolean => groups.includes(g);

  // The learners named by the file.
  const wanted = [...new Set(rows.map((r) => r.admission_no.trim().toLowerCase()))];
  const learnerRows =
    wanted.length === 0
      ? []
      : (
          await tx.query<LearnerRecord>(
            `SELECT id, admission_no, full_name, gender, boarding, new_admission, date_of_birth::text AS date_of_birth,
                    home_address, home_landmark, home_lat, home_lng, birth_cert_no, upi_no, nationality, religion, previous_school, active
               FROM learners
              WHERE tenant_id = $1 AND lower(trim(admission_no)) = ANY($2::text[])`,
            [tenantId, wanted],
          )
        ).rows;
  const learners = new Map(learnerRows.map((l) => [l.admission_no.trim().toLowerCase(), l]));
  const learnerIds = learnerRows.filter((l) => l.active).map((l) => l.id);

  // ---- class
  type ClassRec = { id: string; name: string; academic_year_id: string; is_current: boolean; year_label: string };
  let classIndex = new Map<string, ClassRec[]>();
  const membershipByLearner = new Map<string, Map<string, { classId: string; className: string }>>();
  if (has("class")) {
    const classes = await tx.query<ClassRec>(
      `SELECT c.id, c.name, c.academic_year_id, y.is_current, y.label AS year_label
         FROM classes c
         JOIN academic_years y ON y.id = c.academic_year_id AND y.tenant_id = c.tenant_id
        WHERE c.tenant_id = $1 AND c.active = true AND c.archived_at IS NULL`,
      [tenantId],
    );
    classIndex = indexByName(classes.rows);
    const memberships = await tx.query<{ learner_id: string; class_id: string; academic_year_id: string; class_name: string }>(
      `SELECT m.learner_id, m.class_id, m.academic_year_id, c.name AS class_name
         FROM class_memberships m
         JOIN classes c ON c.id = m.class_id AND c.tenant_id = m.tenant_id
        WHERE m.tenant_id = $1 AND m.active = true AND m.learner_id = ANY($2::uuid[])`,
      [tenantId, learnerIds],
    );
    for (const m of memberships.rows) {
      const byYear = membershipByLearner.get(m.learner_id) ?? new Map();
      byYear.set(m.academic_year_id, { classId: m.class_id, className: m.class_name });
      membershipByLearner.set(m.learner_id, byYear);
    }
  }

  // ---- bus
  type RouteRec = { id: string; name: string };
  type StopRec = { id: string; route_id: string; name: string; fare_band_id: string | null; band_one_way: boolean | null };
  let routeIndex = new Map<string, RouteRec[]>();
  const stopIndexByRoute = new Map<string, Map<string, StopRec[]>>();
  const riderByLearner = new Map<string, { route_id: string; stop_id: string | null; trip: LearnerUpdateTrip }>();
  const ridersOnRoute = new Map<string, number>();
  const capacityOfRoute = new Map<string, number>();
  if (has("bus")) {
    const routes = await tx.query<RouteRec>(`SELECT id, name FROM transport_routes WHERE tenant_id = $1 AND active = true`, [tenantId]);
    routeIndex = indexByName(routes.rows);
    const stops = await tx.query<StopRec>(
      `SELECT s.id, s.route_id, s.name, s.fare_band_id, (b.one_way_minor IS NOT NULL) AS band_one_way
         FROM route_stops s
         LEFT JOIN transport_fare_bands b ON b.id = s.fare_band_id AND b.tenant_id = s.tenant_id
        WHERE s.tenant_id = $1 AND s.active = true`,
      [tenantId],
    );
    for (const [route_id, list] of groupBy(stops.rows, (s) => s.route_id)) stopIndexByRoute.set(route_id, indexByName(list));
    const riders = await tx.query<{ learner_id: string; route_id: string; stop_id: string | null; trip: LearnerUpdateTrip }>(
      `SELECT learner_id, route_id, stop_id, trip FROM learner_transport WHERE tenant_id = $1 AND learner_id = ANY($2::uuid[])`,
      [tenantId, learnerIds],
    );
    for (const r of riders.rows) riderByLearner.set(r.learner_id, r);
    const counts = await tx.query<{ route_id: string; n: number }>(
      `SELECT route_id, count(*)::int AS n FROM learner_transport WHERE tenant_id = $1 GROUP BY route_id`,
      [tenantId],
    );
    for (const c of counts.rows) ridersOnRoute.set(c.route_id, c.n);
    const caps = await tx.query<{ route_id: string; capacity: number }>(
      `SELECT va.route_id, min(v.capacity)::int AS capacity
         FROM vehicle_assignments va
         JOIN vehicles v ON v.id = va.vehicle_id AND v.tenant_id = va.tenant_id
        WHERE va.tenant_id = $1 AND va.route_id IS NOT NULL AND va.active = true AND v.active = true AND v.capacity IS NOT NULL
        GROUP BY va.route_id`,
      [tenantId],
    );
    for (const c of caps.rows) capacityOfRoute.set(c.route_id, c.capacity);
  }

  // ---- activities
  type ActivityRec = { id: string; name: string; fee_id: string | null; open: boolean };
  let openActivityIndex = new Map<string, ActivityRec[]>();
  let closedActivityKeys = new Set<string>();
  const activityById = new Map<string, ActivityRec>();
  const activitiesOfLearner = new Map<string, Set<string>>();
  if (has("activities")) {
    const all = await tx.query<ActivityRec>(
      `SELECT id, name, fee_id, (active = true AND archived_at IS NULL) AS open FROM activities WHERE tenant_id = $1`,
      [tenantId],
    );
    for (const a of all.rows) activityById.set(a.id, a);
    openActivityIndex = indexByName(all.rows.filter((a) => a.open));
    closedActivityKeys = new Set(all.rows.filter((a) => !a.open).map((a) => nameKey(a.name)));
    const members = await tx.query<{ learner_id: string; activity_id: string }>(
      `SELECT learner_id, activity_id FROM activity_members WHERE tenant_id = $1 AND learner_id = ANY($2::uuid[])`,
      [tenantId, learnerIds],
    );
    for (const m of members.rows) {
      const set = activitiesOfLearner.get(m.learner_id) ?? new Set<string>();
      set.add(m.activity_id);
      activitiesOfLearner.set(m.learner_id, set);
    }
  }

  // ---- boarding houses
  type HouseRec = { id: string; name: string; gender: string; capacity: number };
  let houseIndex = new Map<string, HouseRec[]>();
  const occupancy = new Map<string, number>();
  const allocationOfLearner = new Map<string, { house_id: string; house_name: string }>();
  if (has("house")) {
    const houses = await tx.query<HouseRec>(`SELECT id, name, gender, capacity FROM boarding_houses WHERE tenant_id = $1 AND active = true`, [tenantId]);
    houseIndex = indexByName(houses.rows);
    const counts = await tx.query<{ house_id: string; n: number }>(
      `SELECT house_id, count(*)::int AS n FROM boarding_allocations WHERE tenant_id = $1 AND status = 'active' GROUP BY house_id`,
      [tenantId],
    );
    for (const c of counts.rows) occupancy.set(c.house_id, c.n);
    const allocs = await tx.query<{ learner_id: string; house_id: string; house_name: string }>(
      `SELECT a.learner_id, a.house_id, h.name AS house_name
         FROM boarding_allocations a
         JOIN boarding_houses h ON h.id = a.house_id AND h.tenant_id = a.tenant_id
        WHERE a.tenant_id = $1 AND a.status = 'active' AND a.learner_id = ANY($2::uuid[])`,
      [tenantId, learnerIds],
    );
    for (const a of allocs.rows) allocationOfLearner.set(a.learner_id, a);
  }

  const plans: RowPlan[] = [];
  const flags = { paidActivityAdded: false };

  for (const row of rows) {
    const learner = learners.get(row.admission_no.trim().toLowerCase());
    if (!learner) {
      errors.push({ line: row.line, message: `admission_no ${row.admission_no} is not in the school: add them with Import learners first` });
      continue;
    }
    if (!learner.active) {
      errors.push({ line: row.line, message: `learner ${row.admission_no} is archived (restore the learner first)` });
      continue;
    }

    const problems: string[] = [];
    const rowNotices: string[] = [];
    // Changes to the shared counters are held until the row is known to be good, so a row with a problem cannot fill a bus or a house for a later row.
    const commit: Array<() => void> = [];
    const plan: RowPlan = {
      line: row.line,
      admission_no: learner.admission_no,
      learnerId: learner.id,
      learnerName: learner.full_name,
      patch: {},
      placeInClass: null,
      setBus: null,
      addActivities: [],
      allocateHouse: null,
      changes: [],
    };

    // ---- details: only what is given and differs
    if (row.details) {
      const current = learner as unknown as Record<string, unknown>;
      const labels: string[] = [];
      for (const [field, value] of Object.entries(row.details)) {
        if (current[field] === value) continue;
        (plan.patch as Record<string, unknown>)[field] = value;
        const label = DETAIL_LABELS[field as keyof LearnerUpdateDetails];
        if (!labels.includes(label)) labels.push(label);
      }
      if (labels.length > 0) plan.changes.push(`Details: ${labels.join(", ")}`);
    }
    const boarderAfter = row.details?.boarding ?? learner.boarding;

    // ---- class
    if (row.class) {
      const found = classIndex.get(nameKey(row.class)) ?? [];
      // A class belongs to one academic year. Two classes of one year with the same key cannot be told apart and are left out;
      // when the name is in several years, the current year's is meant.
      const perYear = groupBy(found, (c) => c.academic_year_id);
      const candidates = [...perYear.values()].filter((list) => list.length === 1).map((list) => list[0]!);
      const clashed = perYear.size > candidates.length;
      let chosen: ClassRec | undefined;
      if (candidates.length === 1) chosen = candidates[0];
      else if (candidates.length > 1) {
        chosen = candidates.find((c) => c.is_current);
        if (!chosen) problems.push(`class "${row.class}" matches more than one class (in different academic years, none of them the current one)`);
      } else if (clashed) problems.push(`class "${row.class}" matches more than one class: use the class's exact name`);
      else problems.push(`class "${row.class}" is not one of this school's classes`);
      if (chosen) {
        const there = membershipByLearner.get(learner.id)?.get(chosen.academic_year_id);
        if (!there) {
          plan.placeInClass = { classId: chosen.id, className: chosen.name };
          plan.changes.push(`Class: ${chosen.name}`);
          if (!chosen.is_current) rowNotices.push(`class ${chosen.name} is in academic year ${chosen.year_label}, not the current year`);
        } else if (there.classId !== chosen.id) {
          rowNotices.push(`already in ${there.className}; class ${chosen.name} not given (move them from Manage)`);
        }
      }
    }

    // ---- bus
    if (row.route && row.stop) {
      const routes = routeIndex.get(nameKey(row.route)) ?? [];
      if (boarderAfter) {
        problems.push("boarders are not put on a bus");
      } else if (routes.length === 0) {
        problems.push(`route "${row.route}" is not one of this school's bus routes`);
      } else if (routes.length > 1) {
        problems.push(`route "${row.route}" matches more than one route: use the route's exact name`);
      } else {
        const route = routes[0]!;
        const stops = stopIndexByRoute.get(route.id)?.get(nameKey(row.stop)) ?? [];
        if (stops.length === 0) problems.push(`stop "${row.stop}" is not a stop of route ${route.name}`);
        else if (stops.length > 1) problems.push(`stop "${row.stop}" matches more than one stop of route ${route.name}: use the stop's exact name`);
        else {
          const stop = stops[0]!;
          const rider = riderByLearner.get(learner.id);
          const effectiveTrip: LearnerUpdateTrip = row.trip ?? rider?.trip ?? "two_way";
          const same = rider && rider.route_id === route.id && rider.stop_id === stop.id && rider.trip === effectiveTrip;
          if (!same) {
            // The same vehicle-capacity rule assignLearnerTransport enforces, counting the riders earlier rows of this file put on the route.
            const capacity = capacityOfRoute.get(route.id);
            const others = (ridersOnRoute.get(route.id) ?? 0) - (rider?.route_id === route.id ? 1 : 0);
            if (capacity !== undefined && others + 1 > capacity) {
              problems.push(`route ${route.name} is full: its vehicle takes ${capacity} riders`);
            } else {
              plan.setBus = { routeId: route.id, stopId: stop.id, trip: row.trip ?? null, routeName: route.name, stopName: stop.name, effectiveTrip };
              plan.changes.push(`Bus: ${route.name}, ${stop.name} stop, ${tripWords(effectiveTrip)}`);
              if (stop.fare_band_id === null) {
                rowNotices.push(`${learner.admission_no} cannot be billed transport until ${stop.name} has a fare band`);
              } else if (effectiveTrip === "one_way" && stop.band_one_way === false) {
                rowNotices.push(`the fare band of ${stop.name} has no one-way price, so a one-way rider there cannot be billed`);
              }
              commit.push(() => {
                if (rider) ridersOnRoute.set(rider.route_id, (ridersOnRoute.get(rider.route_id) ?? 1) - 1);
                ridersOnRoute.set(route.id, (ridersOnRoute.get(route.id) ?? 0) + 1);
              });
            }
          }
        }
      }
    }

    // ---- activities: only ever added; one activity per fee
    if (row.activities && row.activities.length > 0) {
      const mine = new Set(activitiesOfLearner.get(learner.id) ?? []);
      const added: Array<{ id: string; name: string; fee_id: string | null }> = [];
      for (const wantedName of row.activities) {
        const key = nameKey(wantedName);
        const found = openActivityIndex.get(key) ?? [];
        if (found.length === 0) {
          problems.push(
            closedActivityKeys.has(key)
              ? `activity "${wantedName}" is closed or archived and takes no members`
              : `activity "${wantedName}" is not one of this school's activities`,
          );
          continue;
        }
        if (found.length > 1) {
          problems.push(`activity "${wantedName}" matches more than one activity: use the activity's exact name`);
          continue;
        }
        const activity = found[0]!;
        if (mine.has(activity.id)) continue; // already a member
        const sameFee = activity.fee_id
          ? [...mine].map((id) => activityById.get(id)).find((o) => o && o.id !== activity.id && o.fee_id === activity.fee_id)
          : undefined;
        if (sameFee) {
          rowNotices.push(`already in ${sameFee.name}, which is charged the same fee; ${activity.name} not added (a learner takes one activity per fee)`);
          continue;
        }
        mine.add(activity.id);
        added.push(activity);
      }
      if (added.length > 0) {
        plan.addActivities = added.map((a) => ({ id: a.id, name: a.name }));
        plan.changes.push(`Activities: ${added.map((a) => a.name).join(", ")}`);
        if (added.some((a) => a.fee_id)) commit.push(() => {
          flags.paidActivityAdded = true;
        });
      }
    }

    // ---- boarding house
    if (row.house && row.bed) {
      const found = houseIndex.get(nameKey(row.house)) ?? [];
      if (found.length === 0) problems.push(`house "${row.house}" is not one of this school's boarding houses`);
      else if (found.length > 1) problems.push(`house "${row.house}" matches more than one house: use the house's exact name`);
      else {
        const house = found[0]!;
        const there = allocationOfLearner.get(learner.id);
        if (!there) {
          if ((occupancy.get(house.id) ?? 0) >= house.capacity) {
            problems.push(`house ${house.name} is full: it has ${house.capacity} beds, counting the learners earlier rows of this file put in it`);
          } else {
            plan.allocateHouse = { houseId: house.id, houseName: house.name, bed: row.bed };
            plan.changes.push(`House: ${house.name}, bed ${row.bed}`);
            if (!boarderAfter) rowNotices.push(`${learner.admission_no} is not marked as a boarder but is given a bed in ${house.name}`);
            if (house.gender !== "mixed" && (house.gender === "boys") !== ((row.details?.gender ?? learner.gender) === "male")) {
              rowNotices.push(`${house.name} is a ${house.gender === "boys" ? "boys'" : "girls'"} house`);
            }
            commit.push(() => occupancy.set(house.id, (occupancy.get(house.id) ?? 0) + 1));
          }
        } else if (there.house_id !== house.id) {
          rowNotices.push(`already in ${there.house_name}; ${house.name} not given (left as is)`);
        }
      }
    }

    if (problems.length > 0) {
      errors.push({ line: row.line, message: problems.join("; ") });
      continue;
    }
    for (const apply of commit) apply();
    for (const message of rowNotices) notices.push({ line: row.line, message });
    plans.push(plan);
  }

  if (flags.paidActivityAdded) {
    notices.unshift({ line: 0, message: "A learner added to a paid activity is not charged on an invoice that has already been billed." });
  }

  const changed = plans.filter(hasChanges);
  const summary: LearnerUpdatesSummary = {
    learners_changed: changed.length,
    unchanged_rows: plans.length - changed.length,
    details_changed: plans.filter((p) => Object.keys(p.patch).length > 0).length,
    class_placed: plans.filter((p) => p.placeInClass !== null).length,
    bus_set: plans.filter((p) => p.setBus !== null).length,
    activities_added: plans.reduce((n, p) => n + p.addActivities.length, 0),
    houses_allocated: plans.filter((p) => p.allocateHouse !== null).length,
  };
  const digest = createHash("sha256")
    .update(
      stableJson({
        rows: changed.map((p) => [p.line, p.learnerId, p.patch, p.placeInClass?.classId ?? null, p.setBus ? [p.setBus.routeId, p.setBus.stopId, p.setBus.trip] : null, p.addActivities.map((a) => a.id), p.allocateHouse ? [p.allocateHouse.houseId, p.allocateHouse.bed] : null]),
        notices,
      }),
      "utf8",
    )
    .digest("hex");
  return { errors, notices, summary, rows: plans, digest };
}

// ---------------------------------------------------------------- preview and apply

interface StoredPreview {
  groups?: LearnerUpdateGroup[];
  rows?: LearnerUpdateRow[];
  errors?: LearnerUpdateMessage[];
  plan_sha256?: string;
  result?: Partial<LearnerUpdatesSummary>;
}

export async function previewLearnerUpdatesCsvImport(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; csv: string; ip?: string | null; requireGroupRights: RequireGroupRights },
): Promise<LearnerUpdatesPreview> {
  const parsed = parseLearnerUpdatesCsv(input.csv, await schoolToday(tx, input.tenantId));
  // What the file touches decides what the caller needs: a person who may only change bus routes cannot rewrite learners' names with a file.
  await input.requireGroupRights(parsed.groups);
  const plan = await planLearnerUpdates(tx, input.tenantId, parsed.rows, parsed.groups);
  const writes = plan.rows.reduce((n, p) => n + writesOf(p), 0);
  if (writes > MAX_WRITES_PER_FILE) throw validationError(tooManyWrites(writes));

  const errors = [...parsed.errors, ...plan.errors].sort((a, b) => a.line - b.line);
  const error_count = new Set(errors.map((e) => e.line)).size;
  const row_count = parsed.totalDataRows;
  const valid_count = row_count - error_count;
  const errors_truncated = errors.length > MAX_PREVIEW_ERRORS;
  const shownErrors = errors.slice(0, MAX_PREVIEW_ERRORS);
  const notices_truncated = plan.notices.length > MAX_PREVIEW_ERRORS;
  const shownNotices = plan.notices.slice(0, MAX_PREVIEW_ERRORS);

  const payload_sha256 = createHash("sha256").update(input.csv, "utf8").digest("hex");
  // The rows are kept only when the file can be applied: a file with problems is fixed and uploaded again, so holding its learners' names and
  // addresses would serve nothing. (An applied or expired batch is redacted either way.)
  const preview_json: StoredPreview & { summary: LearnerUpdatesSummary; errors_truncated: boolean } = {
    groups: parsed.groups,
    rows: error_count === 0 ? parsed.rows : [],
    errors: shownErrors,
    errors_truncated,
    summary: plan.summary,
    plan_sha256: plan.digest,
  };
  const res = await tx.query<{ id: string }>(
    `INSERT INTO import_batches (
       tenant_id, kind, status, source_name, row_count, valid_count, error_count,
       payload_sha256, preview_json, created_by
     ) VALUES ($1,'learner_updates_csv','previewed','csv',$2,$3,$4,$5,$6::jsonb,$7)
     RETURNING id`,
    [input.tenantId, row_count, valid_count, error_count, payload_sha256, JSON.stringify(preview_json), input.actorUserId],
  );
  const importId = res.rows[0]!.id;
  await recordSecurityEvent(tx, {
    eventType: "import.learner_updates.previewed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip ?? null,
    detail: {
      importId,
      payloadSha256: payload_sha256,
      rowCount: row_count,
      validCount: valid_count,
      errorCount: error_count,
      noticeCount: plan.notices.length,
      groups: parsed.groups,
      learnersChanged: plan.summary.learners_changed,
    },
  });
  return {
    import_id: importId,
    row_count,
    valid_count,
    error_count,
    errors_truncated,
    errors: shownErrors,
    notices_truncated,
    notices: shownNotices,
    groups: parsed.groups,
    summary: plan.summary,
    sample: plan.rows
      .filter(hasChanges)
      .slice(0, MAX_SAMPLE_VALID)
      .map((p) => ({ line: p.line, admission_no: p.admission_no, full_name: p.learnerName, changes: p.changes })),
  };
}

export async function applyLearnerUpdatesCsvImport(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; importId: string; ip?: string | null; requireGroupRights: RequireGroupRights },
): Promise<LearnerUpdatesApplyResult> {
  const batch = await tx.query<{
    status: string;
    created_by: string;
    row_count: number;
    valid_count: number;
    error_count: number;
    payload_sha256: string;
    expires_at: Date | null;
    preview_json: StoredPreview;
  }>(
    `SELECT status, created_by, row_count, valid_count, error_count, payload_sha256, preview_json, expires_at
       FROM import_batches
      WHERE tenant_id = $1 AND id = $2 AND kind = 'learner_updates_csv'
      FOR UPDATE`,
    [input.tenantId, input.importId],
  );
  const row = batch.rows[0];
  if (!row) throw notFound("Import batch not found");

  // Only the person who previewed the file may apply it.
  if (row.created_by !== input.actorUserId) {
    throw forbidden("Only the user who created this import preview may apply it");
  }
  // The file's own groups decide what the caller needs, on the apply as on the preview (the batch remembers its groups, even redacted).
  const groups = (row.preview_json.groups ?? []).filter((g): g is LearnerUpdateGroup => LEARNER_UPDATE_GROUPS.includes(g));
  await input.requireGroupRights(groups);

  // Applying twice is safe: the second call returns what the first did.
  if (row.status === "applied") {
    const stored = row.preview_json.result ?? {};
    return {
      import_id: input.importId,
      learners_changed: stored.learners_changed ?? 0,
      unchanged_rows: stored.unchanged_rows ?? 0,
      details_changed: stored.details_changed ?? 0,
      class_placed: stored.class_placed ?? 0,
      bus_set: stored.bus_set ?? 0,
      activities_added: stored.activities_added ?? 0,
      houses_allocated: stored.houses_allocated ?? 0,
      replayed: true,
    };
  }
  if (row.status === "cancelled") throw conflict("Import batch has been cancelled");
  if (row.status === "expired" || (row.expires_at !== null && row.expires_at.getTime() <= Date.now())) {
    throw conflict("Import preview has expired; preview the file again");
  }
  if (row.status !== "previewed") throw conflict("Import batch is not in previewed state");
  if (row.error_count > 0 || (row.preview_json.errors?.length ?? 0) > 0) {
    throw validationError("Import has validation errors; fix the CSV and preview again");
  }

  const storedRows = Array.isArray(row.preview_json.rows) ? row.preview_json.rows : [];
  if (storedRows.length === 0 || storedRows.length !== row.valid_count) {
    throw validationError("Import batch contains no valid rows to apply");
  }
  if (storedRows.length > MAX_IMPORT_ROWS) {
    throw validationError(`Import batch exceeds maximum row limit of ${MAX_IMPORT_ROWS} rows`);
  }

  // The same checks as the preview, on the stored rows and on the school's records as they are now.
  const today = await schoolToday(tx, input.tenantId);
  const rows: LearnerUpdateRow[] = [];
  for (const r of storedRows) {
    const line = typeof r.line === "number" ? r.line : 0;
    const checked = validateUpdateRow(cellsOfRow(r), today);
    if (!checked.value) throw validationError(`Row on line ${line} failed validation on apply: ${checked.messages.join("; ")}`);
    rows.push({ line, ...checked.value });
  }
  const plan = await planLearnerUpdates(tx, input.tenantId, rows, groups);
  const first = plan.errors[0];
  if (first) {
    throw conflict(`The school's records changed since the preview (line ${first.line}: ${first.message}); preview the file again`);
  }
  const writes = plan.rows.reduce((n, p) => n + writesOf(p), 0);
  if (writes > MAX_WRITES_PER_FILE) throw conflict(`${tooManyWrites(writes)} (The school's records changed since the preview.)`);
  if (plan.digest !== row.preview_json.plan_sha256) {
    throw conflict("The school's records changed since the preview, so the file would now do something different; preview the file again");
  }

  for (const p of plan.rows) {
    if (!hasChanges(p)) continue;
    try {
      // Details first: a change of boarding is in force before the rest of the row is written.
      if (Object.keys(p.patch).length > 0) {
        await updateLearner(tx, { tenantId: input.tenantId, learnerId: p.learnerId, actorUserId: input.actorUserId, ...p.patch, ip: input.ip ?? null });
      }
      if (p.placeInClass) {
        await assignLearnerToClass(tx, {
          tenantId: input.tenantId,
          actorUserId: input.actorUserId,
          learner_id: p.learnerId,
          class_id: p.placeInClass.classId,
          ip: input.ip ?? null,
        });
      }
      if (p.setBus) {
        await assignLearnerTransport(tx, {
          tenantId: input.tenantId,
          learnerId: p.learnerId,
          routeId: p.setBus.routeId,
          stopId: p.setBus.stopId,
          ...(p.setBus.trip ? { trip: p.setBus.trip } : {}),
          actorUserId: input.actorUserId,
        });
      }
      for (const a of p.addActivities) {
        await addMember(tx, { tenantId: input.tenantId, activityId: a.id, learnerId: p.learnerId, actorUserId: input.actorUserId });
      }
      if (p.allocateHouse) {
        await allocateLearnerToHouse(tx, {
          tenantId: input.tenantId,
          actorUserId: input.actorUserId,
          houseId: p.allocateHouse.houseId,
          learnerId: p.learnerId,
          academicYearId: null,
          bedLabel: p.allocateHouse.bed,
          notes: null,
          ip: input.ip ?? null,
        });
      }
    } catch (err) {
      // Something the plan did not see (another request got there first): nothing is kept, and the person is told to preview again.
      if (err instanceof AppError && [400, 404, 409].includes(err.statusCode)) {
        throw conflict(`The school's records changed since the preview (line ${p.line}: ${err.message}); preview the file again`);
      }
      throw err;
    }
  }

  const result: LearnerUpdatesSummary = plan.summary;
  // Raw names, addresses and birth certificate numbers are dropped once the batch is applied; the counts stay.
  const redacted = {
    redacted: true,
    redacted_at: new Date().toISOString(),
    row_count: row.row_count,
    valid_count: row.valid_count,
    error_count: row.error_count,
    groups,
    result,
  };
  await tx.query(
    `UPDATE import_batches
        SET status = 'applied',
            created_count = $3,
            applied_by = $4,
            applied_at = now(),
            preview_json = $5::jsonb
      WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.importId, result.learners_changed, input.actorUserId, JSON.stringify(redacted)],
  );
  await recordSecurityEvent(tx, {
    eventType: "import.learner_updates.applied",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip ?? null,
    detail: {
      importId: input.importId,
      payloadSha256: row.payload_sha256,
      rowCount: row.row_count,
      groups,
      learnersChanged: result.learners_changed,
      unchangedRows: result.unchanged_rows,
      detailsChanged: result.details_changed,
      classPlaced: result.class_placed,
      busSet: result.bus_set,
      activitiesAdded: result.activities_added,
      housesAllocated: result.houses_allocated,
    },
  });
  return { import_id: input.importId, ...result, replayed: false };
}
