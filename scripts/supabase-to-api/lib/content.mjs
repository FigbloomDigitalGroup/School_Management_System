// Homework, learning materials and announcements for the Supabase -> apps/api copy. Pure mapping and counting helpers;
// nothing here sends a request. (lib/content-run.mjs sends.)
//
// Nothing is guessed and nothing the API would refuse is sent. A row the API would refuse, or cannot express without
// saying something the school did not say, is BLOCKED with a stable reason code and a sentence, by source id, never by
// name. A part of a row that the API cannot hold is left out and counted as a WARNING.
//
// The rows are streamed from their own JSON-lines files (lib/content-extract.mjs), so memory does not grow with the
// number of rows.
import { forTenant, shortHash } from "./attendance.mjs";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HAND_IN = new Set(["paper", "in_person", "upload"]);
// The API's school roles (apps/api/src/modules/identity/roles.ts). Guard and receptionist are retired there: the copy makes
// them `staff`, so a notice to "guards" cannot be kept as one.
const API_ROLES = new Set(["school_admin", "teacher", "parent", "student", "driver", "staff"]);
const RETIRED_ROLES = new Set(["guard", "receptionist"]);

const blank = (v) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
const blocked = (code, reason) => ({ blocked: { code, reason } });
// The API measures text in JavaScript string length (UTF-16 units), as zod does: so does this file.
const isCalendarDate = (s) => typeof s === "string" && ISO_DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** JSON with the keys in order, so two audiences that mean the same thing give the same text. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A hash of whatever identifies a record by its content: how a record is found again if the ledger is lost. */
export const contentDigest = (value) => shortHash(stableStringify(value), 40);

// ---------------------------------------------------------------------------------------------------------------
// Homework (Supabase `assignments`)

/**
 * The "For parents" guide. Supabase checks its shape; the API's request schema is stricter in three places (a need of more
 * than 80 characters, more than 20 needs, minutes that are not a whole number). A part the API would refuse is left out and
 * counted, never cut short. Tidied as the API tidies it, so what is sent is what is stored.
 */
export function mapParentGuide(raw) {
  const warned = [];
  if (raw === null || raw === undefined) return { guide: null, warned };
  if (typeof raw !== "object" || Array.isArray(raw)) return { guide: null, warned: ["the parent guide is not in the shape the API accepts; left out"] };
  const out = {};
  for (const key of ["about", "help", "avoid"]) {
    const v = raw[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") warned.push(`parent guide: ${key} is not text; left out`);
    else if (v.trim() !== "") out[key] = v.trim();
  }
  if (raw.needs !== undefined && raw.needs !== null) {
    if (!Array.isArray(raw.needs)) {
      warned.push("parent guide: needs is not a list; left out");
    } else {
      const needs = [];
      for (const n of raw.needs) {
        if (typeof n !== "string") {
          warned.push("parent guide: a need is not text; left out");
          continue;
        }
        const t = n.trim();
        if (t === "") continue;
        if (t.length > 80) {
          warned.push("parent guide: a need is longer than 80 characters, which the API refuses; that need was left out");
          continue;
        }
        if (!needs.some((x) => x.toLowerCase() === t.toLowerCase())) needs.push(t);
      }
      if (needs.length > 20) {
        warned.push("parent guide: more than 20 needs, which the API refuses; the first 20 are kept");
        needs.length = 20;
      }
      if (needs.length) out.needs = needs;
    }
  }
  if (raw.minutes !== undefined && raw.minutes !== null) {
    if (Number.isInteger(raw.minutes) && raw.minutes >= 1 && raw.minutes <= 600) out.minutes = raw.minutes;
    else warned.push("parent guide: minutes is not a whole number from 1 to 600; left out");
  }
  return { guide: Object.keys(out).length ? out : null, warned };
}

/**
 * Maps one `assignments` row. Returns { item, warned } or { blocked: { code, reason } }.
 * `ctx`: classKeyBySourceId, subjectKeyBySourceId, terms (source term id -> { key, starts_on, ends_on }).
 *
 * The API needs a TERM and Supabase homework has none. It is the term the due date falls in, which is a fact about the row;
 * a due date in no copied term (or in two) is blocked, not given the nearest one.
 */
export function mapHomeworkRow(row, ctx) {
  const title = typeof row.title === "string" ? row.title.trim() : "";
  if (title.length < 1 || title.length > 160) return blocked("title_length", "the title must be 1-160 characters (Supabase allows up to 200); the API refuses a longer one and it is not cut short");
  if (typeof row.body !== "string") return blocked("body_missing", "the instructions are missing");
  if (row.body.length > 8000) return blocked("body_too_long", "the instructions are longer than 8000 characters, which the API refuses (Supabase has no limit); they are not cut short");
  if (!isCalendarDate(row.due_on)) return blocked("due_date_invalid", "the due date is not a calendar date");
  if (!HAND_IN.has(row.hand_in)) return blocked("hand_in_invalid", "the hand-in method is not paper, in person or upload");
  const classKey = ctx.classKeyBySourceId.get(row.class_id);
  if (!classKey) return blocked("class_not_copied", "the class was not copied (not in the snapshot, or blocked: see the class entries)");
  const subjectKey = ctx.subjectKeyBySourceId.get(row.subject_id);
  if (!subjectKey) return blocked("subject_not_copied", "the subject was not copied (not in the snapshot, or blocked: see the subject entries)");
  const terms = [...ctx.terms.values()].filter((t) => row.due_on >= t.starts_on && row.due_on <= t.ends_on);
  if (terms.length === 0) return blocked("due_date_outside_terms", "the API files homework under a term and Supabase does not; the due date is inside no term being copied, so no term is chosen for it");
  if (terms.length > 1) return blocked("term_ambiguous", "the due date is inside more than one term being copied, so no term is chosen for it");
  const { guide, warned } = mapParentGuide(row.parent_guide);
  return {
    item: {
      sourceId: row.id,
      key: `homework:${row.id}`,
      classKey,
      subjectKey,
      termKey: terms[0].key,
      body: { title, due_on: row.due_on, body: row.body, hand_in: row.hand_in, ...(guide ? { parent_guide: guide } : {}) },
    },
    warned,
  };
}

/** The body of one homework request, once the ids are known. */
export const homeworkRequestBody = (item, ids) => ({ class_id: ids.klass, subject_id: ids.subject, term_id: ids.term, ...item.body });

/** How an item the API already holds is recognised (a lost ledger): what a person would call "the same homework". */
export const homeworkDigest = (e) => contentDigest([e.class_id, e.subject_id, e.title, e.due_on, e.body]);

// ---------------------------------------------------------------------------------------------------------------
// Learning materials (Supabase `learning_materials`)

/** The API's own rule for a material's link (apps/api/src/modules/academics/assessments.ts, materialUrl). */
function acceptedLink(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const url = value.trim();
  if (url.length > 2000) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) return null;
  return url;
}

export function mapMaterialRow(row, ctx) {
  const title = typeof row.title === "string" ? row.title.trim() : "";
  if (title.length < 1 || title.length > 160) return blocked("title_length", "the title must be 1-160 characters");
  if (row.has_file) {
    return blocked("file_needs_bucket", "it is an uploaded file, and the API holds no file bytes for materials yet (metadata and a link only); copying it without the file would leave an empty entry");
  }
  const description = typeof row.description === "string" && row.description.trim() !== "" ? row.description : null;
  if (description && description.length > 4000) return blocked("description_too_long", "the description is longer than 4000 characters, which the API refuses; it is not cut short");
  const url = acceptedLink(row.url);
  if (!url) return blocked("link_not_accepted", "the link is missing, or not an https link the API accepts (no password in it, at most 2000 characters)");
  const classKey = ctx.classKeyBySourceId.get(row.class_id);
  if (!classKey) return blocked("class_not_copied", "the class was not copied (not in the snapshot, or blocked: see the class entries)");
  const subjectKey = ctx.subjectKeyBySourceId.get(row.subject_id);
  if (!subjectKey) return blocked("subject_not_copied", "the subject was not copied (not in the snapshot, or blocked: see the subject entries)");
  const warned = [];
  if (row.kind && row.kind !== "link") warned.push(`the kind "${row.kind}" is not kept; the API holds a link without a kind`);
  return {
    item: {
      sourceId: row.id,
      key: `material:${row.id}`,
      classKey,
      subjectKey,
      // A draft stays a draft: publishing it would show the family something the school never published.
      publish: Boolean(row.published_at),
      body: { title, ...(description ? { description } : {}), url },
    },
    warned,
  };
}

export const materialRequestBody = (item, ids) => ({ ...item.body, class_id: ids.klass, subject_id: ids.subject });
export const materialDigest = (e) => contentDigest([e.title, e.description ?? null, e.class_id, e.subject_id, e.url ?? null]);

// ---------------------------------------------------------------------------------------------------------------
// Announcements (Supabase `announcements`)

/**
 * The audience. The API evaluates an audience against its own LOGIN accounts when a person opens their inbox, and it is
 * narrower in its vocabulary than Supabase's: no `recipients` (guardians or students only), no `level` on a year, no named
 * people (the copy makes no logins). What it cannot say exactly, it does not say loosely: those are blocked.
 * Returns { audience, warned } (class and year audiences carry the class key until the ids are known) or { blocked }.
 */
export function mapAudience(audience, ctx) {
  if (!audience || typeof audience !== "object" || Array.isArray(audience) || typeof audience.kind !== "string") {
    return blocked("audience_unreadable", "the audience is missing or not in a shape the copy understands");
  }
  const warned = [];
  const recipients = audience.recipients;
  const sideOnly = recipients !== undefined && recipients !== null && recipients !== "both";
  switch (audience.kind) {
    case "whole_school":
      return { audience: { kind: "whole_school" }, warned };
    case "role": {
      if (RETIRED_ROLES.has(audience.role)) return blocked("audience_role_not_in_api", `the API has no ${audience.role} role (they are copied as staff), so a notice to them would reach every staff member`);
      if (!API_ROLES.has(audience.role)) return blocked("audience_role_not_in_api", "the audience names a role the API does not have");
      return { audience: { kind: "role", role: audience.role }, warned };
    }
    case "roles": {
      const roles = Array.isArray(audience.roles) ? audience.roles : [];
      if (roles.length === 0) return blocked("audience_unreadable", "the audience names no roles");
      if (roles.some((r) => RETIRED_ROLES.has(r) || !API_ROLES.has(r))) {
        return blocked("audience_role_not_in_api", "the audience names a role the API does not have (guard, receptionist or another), and dropping it would change who the notice reaches");
      }
      return { audience: { kind: "roles", roles: [...new Set(roles)] }, warned };
    }
    case "user":
    case "people":
      return blocked("audience_named_people", "the notice is addressed to named people; the API addresses people by login account, and the copy creates no logins");
    case "class": {
      if (sideOnly) return blocked("audience_recipients_unsupported", "the notice goes to the class's guardians only, or its learners only; the API's class audience has no such choice and would reach both");
      const classKey = ctx.classKeyBySourceId.get(audience.class_id);
      if (!classKey) return blocked("audience_class_not_copied", "the class it was sent to was not copied");
      warned.push("a class notice also reaches the class's teachers on the API; on Supabase it reached the parents and learners only");
      return { audience: { kind: "class", classKey }, warned };
    }
    case "form_level": {
      if (sideOnly) return blocked("audience_recipients_unsupported", "the notice goes to a year's guardians only, or its learners only; the API's year audience has no such choice and would reach both");
      const n = audience.form_level;
      if (!Number.isInteger(n) || n < 1 || n > 12) return blocked("audience_unreadable", "the year it was sent to is not a whole number from 1 to 12");
      const levels = ctx.levelsByFormLevel.get(n);
      if (!blank(audience.level) && levels && [...levels].some((l) => l !== audience.level)) {
        return blocked("audience_level_ambiguous", "the notice names a school level as well as a year; the API matches on the year number alone, and this school has classes of another level in that year");
      }
      warned.push("a year notice also reaches that year's teachers on the API; on Supabase it reached the parents and learners only");
      return { audience: { kind: "form_level", form_level: n }, warned };
    }
    default:
      return blocked("audience_unknown_kind", "the audience is of a kind the copy does not know");
  }
}

/** The API audience, once the class id is known. */
export function resolveAudience(template, classId) {
  if (template.kind === "class") return { kind: "class", class_id: classId };
  const rest = { ...template };
  delete rest.classKey;
  return rest;
}

export function mapAnnouncementRow(row, ctx) {
  const subject = typeof row.subject === "string" ? row.subject : "";
  const body = typeof row.body === "string" ? row.body : "";
  if (subject.length > 200 || subject.trim() === "") return blocked("subject_length", "the subject must be 1-200 characters");
  if (body.length > 20000 || body.trim() === "") return blocked("body_length", "the text must be 1-20000 characters");
  const audience = mapAudience(row.audience, ctx);
  if (audience.blocked) return audience;
  const warned = [...audience.warned];
  const channels = Array.isArray(row.channels) ? row.channels : [];
  if (channels.some((c) => c !== "in_app")) {
    warned.push("it also went out by push, SMS or e-mail; the copy sends in-app only, so no family is notified again about an old notice");
  }
  return {
    item: {
      sourceId: row.id,
      key: `announcement:${row.id}`,
      // A draft stays a draft: publishing it would show families something the school never sent.
      publish: Boolean(row.published_at),
      audience: audience.audience,
      body: { subject: subject.trim(), body: body.trim() },
    },
    warned,
  };
}

/** The body of one announcement request. `channels` is always in-app only (the API's default would also send a push). */
export const announcementRequestBody = (item, classId) => ({ ...item.body, audience: resolveAudience(item.audience, classId), channels: ["in_app"] });
export const announcementDigest = (e) => contentDigest([e.subject, e.body, e.audience]);

// ---------------------------------------------------------------------------------------------------------------
// Walking and counting

export const CONTENT_KINDS = ["homework", "materials", "announcements"];
export const MAPPERS = { homework: mapHomeworkRow, materials: mapMaterialRow, announcements: mapAnnouncementRow };

/**
 * Counts, for the plan report: how many rows would be copied, how many published, how many left as drafts, and which are
 * blocked and why. Streams each file; memory stays flat. Blocked source ids go to `onBlockedRow`, not into the report.
 */
export async function summariseContent(contentPlan, { readRows, tenantId, onBlockedRow = () => {} }) {
  const out = {};
  for (const kind of CONTENT_KINDS) {
    const s = { rows: 0, toCopy: 0, blocked: 0, toPublish: 0, drafts: 0 };
    const blockedReasons = {};
    const warnings = {};
    for await (const row of forTenant(readRows(kind), tenantId)) {
      s.rows += 1;
      const mapped = MAPPERS[kind](row, contentPlan.ctx);
      if (mapped.blocked) {
        s.blocked += 1;
        const slot = (blockedReasons[mapped.blocked.code] ??= { count: 0, reason: mapped.blocked.reason });
        slot.count += 1;
        onBlockedRow({ kind, sourceId: row.id, code: mapped.blocked.code, reason: mapped.blocked.reason });
        continue;
      }
      s.toCopy += 1;
      if (kind !== "homework") {
        if (mapped.item.publish) s.toPublish += 1;
        else s.drafts += 1;
      }
      for (const w of mapped.warned) warnings[w] = (warnings[w] ?? 0) + 1;
    }
    out[kind] = { ...s, blockedReasons, warnings };
  }
  return out;
}
