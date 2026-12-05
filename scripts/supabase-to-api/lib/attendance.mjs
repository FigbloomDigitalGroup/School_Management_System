// Attendance for the Supabase -> apps/api copy: the morning and afternoon registers, the school's attendance
// settings and early sign-outs. Pure mapping and streaming helpers; nothing here sends a request.
//
// Registers are the biggest table by rows (a school writes one row per learner per day per session), so they are
// never held in memory: extract.mjs writes them as JSON lines sorted by class and day, and everything here walks the
// file one class-day at a time. A class-day is the unit of resume: when every row of it is in the API it is marked
// done in the ledger, with a digest of its content so a changed row is sent again.
//
// Nothing is guessed. A row the API would refuse is BLOCKED with the reason, by source id, never by name.
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// The same pattern the API checks on marked_at (apps/api/src/http/routes/attendance.ts).
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TIME_OF_DAY = /^\d{2}:\d{2}(:\d{2})?$/;
// The API's collector phone shape (apps/api/src/modules/academics/attendance.ts); Supabase's check is the same.
const COLLECTOR_PHONE = /^\+?[0-9][0-9 ()-]{5,19}$/;
const MARKS = new Set(["present", "absent", "late", "excused"]);

const codePoints = (s) => [...s].length;
const blank = (v) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** Local calendar "today" in the school's own time zone, as YYYY-MM-DD. */
export function todayIn(timeZone, now) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Rows of a JSON-lines file, one at a time. A file that is not there (an older snapshot) has no rows. */
export async function* readJsonl(file) {
  if (!existsSync(file)) return;
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim()) yield JSON.parse(line);
  }
}

export const shortHash = (value, length = 8) => createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, length);

/**
 * The school's attendance settings: the API has a write that fits (PUT attendance-settings). A school with no
 * settings row keeps the API's own defaults, which are Supabase's defaults too (no afternoon register, count by session).
 */
export function planAttendanceSettings(rows, tenantId, block) {
  const row = rows.find((r) => r.tenant_id === tenantId);
  if (!row) return null;
  if (typeof row.afternoon_enabled !== "boolean" || !["session", "day"].includes(row.percentage_mode)) {
    block("attendance_settings", tenantId, "afternoon_enabled or percentage_mode is not a value the API accepts");
    return null;
  }
  return { key: `attsettings:${tenantId}`, body: { afternoon_enabled: row.afternoon_enabled, percentage_mode: row.percentage_mode } };
}

/**
 * Early sign-outs. The API stamps the DAY itself (always today in the school's time zone, from the moment the
 * request arrives) and accepts only a time of day, so a sign-out from an earlier day cannot be copied with its
 * date. Those are blocked, not copied with today's date. One from today can be, with its time.
 */
export function planEarlySignOuts({ rows, collectors, learnerKeyBySourceId, placedLearners, today, block }) {
  const collectorFor = new Map(collectors.map((c) => [c.sign_out_id, c]));
  const items = [];
  for (const r of rows) {
    if (r.voided_at) {
      block("early_sign_out", r.id, "it was voided in Supabase; the API records a sign-out as live and a voided one says nothing about the learner leaving");
      continue;
    }
    if (r.taken_on !== today) {
      block("early_sign_out", r.id, "the API dates a sign-out to the day it is recorded, so one from an earlier day cannot be copied with its date (only one from today, in the school's time zone, can)");
      continue;
    }
    const learnerKey = learnerKeyBySourceId.get(r.student_id);
    if (!learnerKey) {
      block("early_sign_out", r.id, "learner not copied (not in the snapshot, or blocked: see the learner entries)");
      continue;
    }
    if (!placedLearners.has(r.student_id)) {
      block("early_sign_out", r.id, "the learner has no class in the copy, and the API records a sign-out only for a learner in a class");
      continue;
    }
    const c = collectorFor.get(r.id);
    if (!c) {
      block("early_sign_out", r.id, "no collector details (ID number, phone, who authorised it); the API requires them");
      continue;
    }
    const text = (v, max) => (typeof v === "string" && v.trim() !== "" && codePoints(v.trim()) <= max ? v.trim() : null);
    const body = {
      reason: text(r.reason, 200),
      collected_by_name: text(r.collected_by_name, 120),
      collected_by_relationship: text(r.collected_by_relationship, 60),
      id_number: text(c.id_number, 30),
      phone: typeof c.phone === "string" && COLLECTOR_PHONE.test(c.phone.trim()) ? c.phone.trim() : null,
      authorised_by: text(c.authorised_by, 120),
      signed_out_time: typeof r.signed_out_local === "string" && TIME_OF_DAY.test(r.signed_out_local) ? r.signed_out_local : null,
    };
    const bad = Object.entries(body).find(([, v]) => v === null)?.[0] ?? (body.id_number && body.id_number.length < 3 ? "id_number" : null);
    if (bad) {
      block("early_sign_out", r.id, `${bad} is missing or not in a shape the API accepts`);
      continue;
    }
    if (!blank(c.note)) {
      if (codePoints(c.note.trim()) > 500) {
        block("early_sign_out", r.id, "note is longer than 500 characters, which the API refuses");
        continue;
      }
      body.note = c.note.trim();
    }
    items.push({ key: `signout:${r.id}`, learnerKey, takenOn: r.taken_on, body });
  }
  return items;
}

/**
 * Maps one attendance row. Returns { item } or { blocked, warned? }; `warned` lists what was left out.
 * `ctx` (from the plan): classKeyBySourceId, learnerKeyBySourceId, placementClassByLearner (learner -> the class they
 * are placed in), terms (source id -> { key, yearKey, starts_on, ends_on }), currentYearKey, today, afternoonEnabled.
 */
export function mapRegisterRow(row, session, ctx) {
  if (session === "afternoon" && !ctx.afternoonEnabled) {
    return { blocked: "it is an afternoon register, and the school's own setting does not take one: the API refuses afternoon registers while that is off, and the tool does not switch it on" };
  }
  if (!MARKS.has(row.mark)) return { blocked: "mark is not present, absent, late or excused" };
  if (!ISO_DATE.test(String(row.taken_on))) return { blocked: "date is not a calendar date" };
  if (row.taken_on > ctx.today) return { blocked: "dated after today in the school's time zone, which the API refuses" };
  const classKey = ctx.classKeyBySourceId.get(row.class_id);
  if (!classKey) return { blocked: "class not copied (not in the snapshot, or blocked: see the class entries)" };
  const learnerKey = ctx.learnerKeyBySourceId.get(row.student_id);
  if (!learnerKey) return { blocked: "learner not copied (not in the snapshot, or blocked: see the learner entries)" };
  if (ctx.placementClassByLearner.get(row.student_id) !== row.class_id) {
    return {
      blocked:
        "the learner is not placed in this class in the copy. Supabase keeps only a learner's current class, so a register from a class they have since left cannot be copied (the API takes a register only for a class the learner belongs to)",
    };
  }
  const term = ctx.terms.get(row.term_id);
  if (!term) return { blocked: "term not copied (not in the snapshot, or blocked: see the term entries)" };
  if (term.yearKey !== ctx.currentYearKey) {
    return { blocked: "its term is in an earlier year than the classes. The tool puts every class in the current year, and the API needs the term to be in the class's year" };
  }
  if (row.taken_on < term.starts_on || row.taken_on > term.ends_on) return { blocked: "dated outside its term, which the API refuses" };

  const warned = [];
  let note = null;
  if (!blank(row.note)) {
    if (codePoints(row.note.trim()) <= 500) note = row.note.trim();
    else warned.push("note is longer than 500 characters; left out");
  }
  let markedAt = null;
  if (typeof row.marked_at === "string" && ISO_STAMP.test(row.marked_at)) markedAt = row.marked_at;
  else warned.push("no usable marked-at time; the API stamps the time of the copy");
  return {
    item: { sourceId: row.id, learnerKey, classKey, termKey: term.key, takenOn: row.taken_on, mark: row.mark, note, markedAt },
    warned,
  };
}

/** The body of one register request, once the ids are known. */
export function registerBody(item, session, ids) {
  return {
    learner_id: ids.learner,
    class_id: ids.klass,
    term_id: ids.term,
    taken_on: item.takenOn,
    mark: item.mark,
    ...(item.note ? { note: item.note } : {}),
    ...(item.markedAt ? { marked_at: item.markedAt } : {}),
    session,
  };
}

/**
 * Walks one session's rows for one school and yields one batch per class and day. `rows` must be the rows of ONE
 * school in the order extract.mjs writes them (class, then day); a file that goes backwards is refused, because a
 * class-day split in two would be marked done after its first half.
 * `sink.blocked(sourceId, reason)` and `sink.warned(reason)` receive what did not make it (counts, never names).
 */
export async function* registerBatches(rows, ctx, session, sink) {
  let current = null;
  let previousKey = "";
  const finish = () => {
    if (!current) return null;
    const batch = { ...current, digest: shortHash(current.items.map((i) => [i.sourceId, i.mark, i.note, i.markedAt, i.termKey]), 16) };
    current = null;
    return batch;
  };
  for await (const row of rows) {
    const key = `${row.class_id}|${row.taken_on}`;
    if (key < previousKey) {
      throw new Error("The attendance file is not sorted by class and day. Run extract.mjs again; the loader will not guess where a class-day ends.");
    }
    previousKey = key;
    if (!current || current.groupKey !== key) {
      const done = finish();
      if (done) yield done;
      current = { groupKey: key, key: `attendance:${session}:${row.class_id}:${row.taken_on}`, session, classSourceId: row.class_id, takenOn: row.taken_on, items: [] };
    }
    const mapped = mapRegisterRow(row, session, ctx);
    if (mapped.blocked) {
      sink.blocked(row.id, mapped.blocked);
      continue;
    }
    for (const w of mapped.warned) sink.warned(w);
    current.items.push(mapped.item);
  }
  const last = finish();
  if (last) yield last;
}

/** Only the rows of one school, from a stream of rows of every school. */
export async function* forTenant(rows, tenantId) {
  for await (const row of rows) if (row.tenant_id === tenantId) yield row;
}

/**
 * Counts, for the plan report: how many register rows would be copied and which are blocked and why. Streams both
 * files; memory stays flat. Blocked source ids go to `blockedFile` (one JSON line each), not into the report.
 */
export async function summariseAttendance(attendancePlan, { readRows, tenantId, onBlockedRow = () => {} }) {
  const out = {};
  for (const session of ["morning", "afternoon"]) {
    const s = { rows: 0, toCopy: 0, blocked: 0, byMark: {}, classes: new Set(), days: new Set() };
    const blockedReasons = {};
    const warnings = {};
    const sink = {
      blocked(sourceId, reason) {
        s.blocked += 1;
        blockedReasons[reason] = (blockedReasons[reason] ?? 0) + 1;
        onBlockedRow({ session, sourceId, reason });
      },
      warned(reason) {
        warnings[reason] = (warnings[reason] ?? 0) + 1;
      },
    };
    for await (const batch of registerBatches(forTenant(readRows(session), tenantId), attendancePlan.ctx, session, sink)) {
      if (batch.items.length > 0) s.classes.add(batch.classSourceId);
      if (batch.items.length > 0) s.days.add(batch.takenOn);
      for (const i of batch.items) {
        s.toCopy += 1;
        s.byMark[i.mark] = (s.byMark[i.mark] ?? 0) + 1;
      }
    }
    s.rows = s.toCopy + s.blocked;
    out[session] = { rows: s.rows, toCopy: s.toCopy, blocked: s.blocked, byMark: s.byMark, classes: s.classes.size, days: s.days.size, blockedReasons, warnings };
  }
  return out;
}
