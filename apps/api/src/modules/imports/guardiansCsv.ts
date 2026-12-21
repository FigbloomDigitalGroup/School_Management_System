import { createHash } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { conflict, forbidden, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { hasFormulaTrigger } from "../directory/learners.js";
import {
  addGuardianLink,
  codePointLength,
  createGuardian,
  GUARDIAN_EMAIL_MAX_LENGTH,
  GUARDIAN_EMAIL_PATTERN,
  GUARDIAN_NAME_MAX_LENGTH,
  GUARDIAN_PHONE_PATTERN,
  GUARDIAN_RELATIONSHIPS,
  type GuardianRelationship,
} from "../directory/guardians.js";
import { MAX_IMPORT_ROWS, MAX_PREVIEW_ERRORS, MAX_SAMPLE_VALID, parseRfc4180Csv } from "./learnersCsv.js";

/**
 * Guardian CSV import: one row is one guardian-to-learner link, found by the learner's admission number.
 *
 * - The learners must already exist (import them first); a guardian with several children is listed on
 *   several rows, and becomes ONE guardian record linked to each of them.
 * - A row is the same guardian as another row, or as a guardian already on file, when the NAME is the same
 *   (ignoring case and extra spaces) and they share an e-mail address or a phone number (compared by digits).
 *   The same name with no contact in common is a different person: nothing is merged on a name alone.
 * - The import only ADDS. A guardian already on file is never edited, and a link that is already there is left as
 *   it is (counted, not an error).
 * - Preview checks the whole file and stores nothing but the batch; apply re-checks against the school's records
 *   as they are now, so a file cannot be applied after the records it was checked against have changed.
 */

export interface GuardianCsvRow {
  line: number;
  admission_no: string;
  guardian_name: string;
  relationship: GuardianRelationship;
  phone: string | null;
  alt_phone: string | null;
  email: string | null;
  is_primary_payer: boolean;
}

export interface GuardianCsvError {
  line: number;
  message: string;
}

export type GuardianRowOutcome = "create" | "link_new" | "link_existing" | "already_linked";

export interface GuardianImportSampleRow extends GuardianCsvRow {
  learner_name: string;
  outcome: GuardianRowOutcome;
}

export interface GuardianImportSummary {
  /** Guardians the apply would make (a person listed on several rows counts once). */
  guardians_to_create: number;
  /** Learner links the apply would make, on new guardians and on guardians already on file. */
  links_to_create: number;
  /** Guardians already on file that would get a link to another learner. */
  existing_guardians_linked: number;
  /** Rows whose guardian is already linked to that learner: left as they are. */
  already_linked: number;
  /** New guardians with no e-mail address: they cannot be invited by e-mail. */
  without_email: number;
  /** New guardians with neither an e-mail address nor a phone number. */
  without_any_contact: number;
}

export interface GuardianImportPreview {
  import_id: string;
  row_count: number;
  valid_count: number;
  error_count: number;
  errors_truncated: boolean;
  errors: GuardianCsvError[];
  summary: GuardianImportSummary;
  sample_valid: GuardianImportSampleRow[];
}

export interface GuardianImportApplyResult {
  import_id: string;
  guardians_created: number;
  links_created: number;
  already_linked: number;
  replayed?: boolean;
}

const REQUIRED_HEADERS = ["admission_no", "guardian_name", "relationship"] as const;
const ALLOWED_HEADERS = new Set<string>([...REQUIRED_HEADERS, "phone", "alt_phone", "email", "pays_fees"]);

const PHONE_RE = new RegExp(GUARDIAN_PHONE_PATTERN);
const EMAIL_RE = new RegExp(GUARDIAN_EMAIL_PATTERN);

function parseYesNo(raw: string): boolean | null {
  const v = raw.trim().toLowerCase();
  if (v === "") return false;
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return null;
}

interface RawGuardianRow {
  admission_no: string;
  guardian_name: string;
  relationship: string;
  phone: string;
  alt_phone: string;
  email: string;
  pays_fees: string;
}

/** One validation contract for preview and apply: the same checks, the same words. */
function validateGuardianRow(raw: RawGuardianRow): { messages: string[]; value?: Omit<GuardianCsvRow, "line"> } {
  const messages: string[] = [];
  const admission_no = raw.admission_no.trim();
  const guardian_name = raw.guardian_name.trim();
  if ([admission_no, guardian_name, raw.phone, raw.alt_phone, raw.email].some((v) => v.includes("\0"))) {
    messages.push("NUL characters are not allowed");
  }

  if (!admission_no) messages.push("admission_no is required");
  else if ([...admission_no].length > 32) messages.push("admission_no is too long");

  if (!guardian_name) messages.push("guardian_name is required");
  else if (codePointLength(guardian_name) > GUARDIAN_NAME_MAX_LENGTH) messages.push("guardian_name is too long");
  else if (hasFormulaTrigger(raw.guardian_name)) messages.push("guardian_name cannot start with a formula character");

  const relationshipRaw = raw.relationship.trim().toLowerCase();
  const relationship = GUARDIAN_RELATIONSHIPS.find((r) => r === relationshipRaw);
  if (!relationship) messages.push("relationship must be mother, father or guardian");

  const phone = raw.phone.trim();
  if (phone !== "" && !PHONE_RE.test(phone)) {
    messages.push("phone is not a valid phone number (5 to 32 digits, +, spaces, brackets and dashes)");
  }
  const alt_phone = raw.alt_phone.trim();
  if (alt_phone !== "" && !PHONE_RE.test(alt_phone)) {
    messages.push("alt_phone is not a valid phone number (5 to 32 digits, +, spaces, brackets and dashes)");
  }
  const email = raw.email.trim();
  if (email !== "" && (email.length > GUARDIAN_EMAIL_MAX_LENGTH || !EMAIL_RE.test(email))) {
    messages.push("email is not a valid e-mail address");
  }

  const pays = parseYesNo(raw.pays_fees);
  if (pays === null) messages.push("pays_fees must be true/false, yes/no, or 1/0");

  if (messages.length > 0 || !relationship || pays === null) return { messages };
  return {
    messages,
    value: {
      admission_no,
      guardian_name,
      relationship,
      phone: phone === "" ? null : phone,
      alt_phone: alt_phone === "" ? null : alt_phone,
      email: email === "" ? null : email,
      is_primary_payer: pays,
    },
  };
}

export function parseGuardianCsv(csv: string): { rows: GuardianCsvRow[]; errors: GuardianCsvError[]; totalDataRows: number } {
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
    if (!ALLOWED_HEADERS.has(col)) throw validationError(`Unsupported CSV header column: ${col}`);
    seen.add(col);
  }
  for (const required of REQUIRED_HEADERS) {
    if (!seen.has(required)) throw validationError(`CSV header missing required column: ${required}`);
  }

  const at = (name: string) => header.indexOf(name);
  const idx = {
    admission_no: at("admission_no"),
    guardian_name: at("guardian_name"),
    relationship: at("relationship"),
    phone: at("phone"),
    alt_phone: at("alt_phone"),
    email: at("email"),
    pays_fees: at("pays_fees"),
  };

  const rows: GuardianCsvRow[] = [];
  const errors: GuardianCsvError[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    const cell = (k: keyof typeof idx) => (idx[k] >= 0 ? (rec.fields[idx[k]] ?? "") : "");
    const messages: string[] = [];
    if (rec.fields.length !== header.length) {
      messages.push(`expected ${header.length} columns but found ${rec.fields.length}`);
    }
    const checked = validateGuardianRow({
      admission_no: cell("admission_no"),
      guardian_name: cell("guardian_name"),
      relationship: cell("relationship"),
      phone: cell("phone"),
      alt_phone: cell("alt_phone"),
      email: cell("email"),
      pays_fees: cell("pays_fees"),
    });
    messages.push(...checked.messages);
    if (messages.length > 0 || !checked.value) {
      errors.push({ line: rec.line, message: messages.join("; ") });
      continue;
    }
    rows.push({ line: rec.line, ...checked.value });
  }
  return { rows, errors, totalDataRows: dataRecordCount };
}

// ---------------------------------------------------------------- matching people

/** Case, accents' composition and runs of spaces do not make two names different people. */
function nameKey(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

function digitsOf(phone: string): string {
  return phone.replace(/\D/g, "");
}

/** What can identify a person besides their name: an e-mail address, or a phone number (by its digits). */
function contactKeys(c: { email: string | null; phone: string | null; alt_phone: string | null }): Set<string> {
  const keys = new Set<string>();
  if (c.email) keys.add(`e:${c.email.trim().toLowerCase()}`);
  for (const p of [c.phone, c.alt_phone]) {
    const d = p ? digitsOf(p) : "";
    if (d) keys.add(`p:${d}`);
  }
  return keys;
}

function shares(a: Set<string>, b: Set<string>): boolean {
  for (const k of a) if (b.has(k)) return true;
  return false;
}

interface ExistingGuardian {
  id: string;
  nameKey: string;
  contacts: Set<string>;
}

interface PlanPerson {
  nameKey: string;
  name: string;
  phone: string | null;
  alt_phone: string | null;
  email: string | null;
  contacts: Set<string>;
  existingId: string | null;
  firstLine: number;
  /** learner id -> the line that links them. */
  learners: Map<string, number>;
  links: Array<{ learner_id: string; relationship: GuardianRelationship; is_primary_payer: boolean }>;
}

export interface GuardianImportPlan {
  errors: GuardianCsvError[];
  summary: GuardianImportSummary;
  /** Guardians to make, each with every learner they are linked to. */
  newGuardians: Array<{
    full_name: string;
    phone: string | null;
    alt_phone: string | null;
    email: string | null;
    learners: Array<{ learner_id: string; relationship: GuardianRelationship; is_primary_payer: boolean }>;
  }>;
  /** Links to add to guardians already on file. */
  existingLinks: Array<{ guardian_id: string; learner_id: string; relationship: GuardianRelationship; is_primary_payer: boolean }>;
  /** What each valid row does, in file order. */
  rowOutcomes: Array<GuardianImportSampleRow>;
}

/**
 * Works out, from the rows and the school's records as they are now, what an apply would do and which rows cannot
 * be applied. Pure reading: preview and apply both call it, so they cannot disagree about a row.
 */
export async function planGuardianImport(tx: Tx, tenantId: string, rows: readonly GuardianCsvRow[]): Promise<GuardianImportPlan> {
  const errors: GuardianCsvError[] = [];

  const learnerRows = await tx.query<{ id: string; admission_no: string; full_name: string; active: boolean }>(
    `SELECT id, admission_no, full_name, active FROM learners WHERE tenant_id = $1`,
    [tenantId],
  );
  const learners = new Map(learnerRows.rows.map((l) => [l.admission_no.trim().toLowerCase(), l]));

  const guardianRows = await tx.query<{ id: string; full_name: string; phone: string | null; alt_phone: string | null; email: string | null }>(
    `SELECT id, full_name, phone, alt_phone, email
       FROM guardians
      WHERE tenant_id = $1 AND active = true
      ORDER BY created_at, id`,
    [tenantId],
  );
  const wantedNames = new Set(rows.map((r) => nameKey(r.guardian_name)));
  const existingByName = new Map<string, ExistingGuardian[]>();
  for (const g of guardianRows.rows) {
    const key = nameKey(g.full_name);
    if (!wantedNames.has(key)) continue;
    const list = existingByName.get(key) ?? [];
    list.push({ id: g.id, nameKey: key, contacts: contactKeys(g) });
    existingByName.set(key, list);
  }

  // The links the guardians that could be matched already have, so a repeated import adds nothing twice.
  const candidateIds = [...existingByName.values()].flat().map((g) => g.id);
  const linkState = new Map<string, "active" | "archived">();
  if (candidateIds.length > 0) {
    const links = await tx.query<{ guardian_id: string; learner_id: string; archived_at: Date | string | null }>(
      `SELECT guardian_id, learner_id, archived_at FROM guardian_links WHERE tenant_id = $1 AND guardian_id = ANY($2::uuid[])`,
      [tenantId, candidateIds],
    );
    for (const l of links.rows) linkState.set(`${l.guardian_id}|${l.learner_id}`, l.archived_at == null ? "active" : "archived");
  }

  const people: PlanPerson[] = [];
  const rowOutcomes: GuardianImportSampleRow[] = [];
  let alreadyLinked = 0;

  for (const row of rows) {
    const learner = learners.get(row.admission_no.trim().toLowerCase());
    if (!learner) {
      errors.push({ line: row.line, message: `no learner with admission_no ${row.admission_no} in this school (import the learners first)` });
      continue;
    }
    if (!learner.active) {
      errors.push({ line: row.line, message: `learner ${row.admission_no} is archived (restore the learner first)` });
      continue;
    }

    const key = nameKey(row.guardian_name);
    const keys = contactKeys(row);
    if (keys.size === 0) {
      // Nothing but a name: it cannot tell two people apart, so it is only ever matched to the same name, with no contact either,
      // already linked to THIS learner. That makes running the same file again add nothing, as it does for everyone else.
      const there = (existingByName.get(key) ?? []).find((g) => g.contacts.size === 0 && linkState.get(`${g.id}|${learner.id}`) === "active");
      if (there) {
        alreadyLinked++;
        rowOutcomes.push({ ...row, learner_name: learner.full_name, outcome: "already_linked" });
        continue;
      }
    }
    let person =
      keys.size > 0
        ? people.find((p) => p.nameKey === key && shares(p.contacts, keys))
        : people.find((p) => p.nameKey === key && p.contacts.size === 0 && p.learners.has(learner.id));
    let isFirstRow = false;

    if (!person) {
      const onFile = keys.size > 0 ? (existingByName.get(key) ?? []).find((g) => shares(g.contacts, keys)) : undefined;
      person = {
        nameKey: key,
        name: row.guardian_name,
        phone: row.phone,
        alt_phone: row.alt_phone,
        email: row.email,
        contacts: new Set([...keys, ...(onFile ? onFile.contacts : [])]),
        existingId: onFile?.id ?? null,
        firstLine: row.line,
        learners: new Map(),
        links: [],
      };
      people.push(person);
      isFirstRow = true;
    } else if (person.existingId === null) {
      // The same new person on another row: their details must agree, and a blank is filled in from the row that has it.
      const clashes: string[] = [];
      if (row.email && person.email && row.email.trim().toLowerCase() !== person.email.trim().toLowerCase()) clashes.push("email");
      if (row.phone && person.phone && digitsOf(row.phone) !== digitsOf(person.phone)) clashes.push("phone");
      if (row.alt_phone && person.alt_phone && digitsOf(row.alt_phone) !== digitsOf(person.alt_phone)) clashes.push("alt_phone");
      if (clashes.length > 0) {
        errors.push({
          line: row.line,
          message: `${clashes.join(" and ")} differ${clashes.length === 1 ? "s" : ""} from line ${person.firstLine}, where the same guardian (${person.name}) is listed: give one person the same details on every row`,
        });
        continue;
      }
      person.email ??= row.email;
      person.phone ??= row.phone;
      person.alt_phone ??= row.alt_phone;
      for (const k of keys) person.contacts.add(k);
    } else {
      for (const k of keys) person.contacts.add(k);
    }

    const earlier = person.learners.get(learner.id);
    if (earlier !== undefined) {
      errors.push({ line: row.line, message: `${person.name} is already listed for learner ${row.admission_no} on line ${earlier}` });
      continue;
    }

    let outcome: GuardianRowOutcome;
    if (person.existingId) {
      const state = linkState.get(`${person.existingId}|${learner.id}`);
      if (state === "archived") {
        errors.push({ line: row.line, message: `${person.name}'s earlier link to learner ${row.admission_no} was removed, and an import cannot bring it back` });
        continue;
      }
      if (state === "active") {
        person.learners.set(learner.id, row.line);
        alreadyLinked++;
        rowOutcomes.push({ ...row, learner_name: learner.full_name, outcome: "already_linked" });
        continue;
      }
      outcome = "link_existing";
    } else {
      outcome = isFirstRow ? "create" : "link_new";
    }
    person.learners.set(learner.id, row.line);
    person.links.push({ learner_id: learner.id, relationship: row.relationship, is_primary_payer: row.is_primary_payer });
    rowOutcomes.push({ ...row, learner_name: learner.full_name, outcome });
  }

  const created = people.filter((p) => p.existingId === null && p.links.length > 0);
  const onFile = people.filter((p) => p.existingId !== null && p.links.length > 0);
  return {
    errors,
    summary: {
      guardians_to_create: created.length,
      links_to_create: people.reduce((n, p) => n + p.links.length, 0),
      existing_guardians_linked: onFile.length,
      already_linked: alreadyLinked,
      without_email: created.filter((p) => !p.email).length,
      without_any_contact: created.filter((p) => !p.email && !p.phone && !p.alt_phone).length,
    },
    newGuardians: created.map((p) => ({ full_name: p.name, phone: p.phone, alt_phone: p.alt_phone, email: p.email, learners: p.links })),
    existingLinks: onFile.flatMap((p) => p.links.map((l) => ({ guardian_id: p.existingId!, ...l }))),
    rowOutcomes,
  };
}

// ---------------------------------------------------------------- preview and apply

export async function previewGuardianCsvImport(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; csv: string; ip?: string | null },
): Promise<GuardianImportPreview> {
  const parsed = parseGuardianCsv(input.csv);
  const plan = await planGuardianImport(tx, input.tenantId, parsed.rows);

  const errors = [...parsed.errors, ...plan.errors].sort((a, b) => a.line - b.line);
  const error_count = new Set(errors.map((e) => e.line)).size;
  const row_count = parsed.totalDataRows;
  const valid_count = row_count - error_count;
  const errors_truncated = errors.length > MAX_PREVIEW_ERRORS;
  const shownErrors = errors.slice(0, MAX_PREVIEW_ERRORS);

  const payload_sha256 = createHash("sha256").update(input.csv, "utf8").digest("hex");
  // The rows are kept only when the file can be applied: a file with problems is fixed and uploaded again, so holding its
  // people's names and phone numbers would serve nothing. (An applied or expired batch is redacted either way.)
  const preview_json = { rows: error_count === 0 ? parsed.rows : [], errors: shownErrors, errors_truncated, summary: plan.summary };
  const res = await tx.query<{ id: string }>(
    `INSERT INTO import_batches (
       tenant_id, kind, status, source_name, row_count, valid_count, error_count,
       payload_sha256, preview_json, created_by
     ) VALUES ($1,'guardians_csv','previewed','csv',$2,$3,$4,$5,$6::jsonb,$7)
     RETURNING id`,
    [input.tenantId, row_count, valid_count, error_count, payload_sha256, JSON.stringify(preview_json), input.actorUserId],
  );
  const importId = res.rows[0]!.id;
  await recordSecurityEvent(tx, {
    eventType: "import.guardians.previewed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip ?? null,
    detail: {
      importId,
      payloadSha256: payload_sha256,
      rowCount: row_count,
      validCount: valid_count,
      errorCount: error_count,
      guardiansToCreate: plan.summary.guardians_to_create,
      linksToCreate: plan.summary.links_to_create,
    },
  });
  return {
    import_id: importId,
    row_count,
    valid_count,
    error_count,
    errors_truncated,
    errors: shownErrors,
    summary: plan.summary,
    sample_valid: plan.rowOutcomes.slice(0, MAX_SAMPLE_VALID),
  };
}

export async function applyGuardianCsvImport(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; importId: string; ip?: string | null },
): Promise<GuardianImportApplyResult> {
  const batch = await tx.query<{
    status: string;
    created_by: string;
    created_count: number;
    row_count: number;
    valid_count: number;
    error_count: number;
    payload_sha256: string;
    expires_at: Date | null;
    preview_json: {
      rows?: GuardianCsvRow[];
      errors?: GuardianCsvError[];
      result?: { guardians_created?: number; links_created?: number; already_linked?: number };
    };
  }>(
    `SELECT status, created_by, created_count, row_count, valid_count, error_count, payload_sha256, preview_json, expires_at
       FROM import_batches
      WHERE tenant_id = $1 AND id = $2 AND kind = 'guardians_csv'
      FOR UPDATE`,
    [input.tenantId, input.importId],
  );
  const row = batch.rows[0];
  if (!row) throw notFound("Import batch not found");

  // Only the person who previewed the file may apply it.
  if (row.created_by !== input.actorUserId) {
    throw forbidden("Only the user who created this import preview may apply it");
  }

  // Applying twice is safe: the second call returns what the first did.
  if (row.status === "applied") {
    const stored = row.preview_json.result;
    return {
      import_id: input.importId,
      guardians_created: stored?.guardians_created ?? row.created_count,
      links_created: stored?.links_created ?? 0,
      already_linked: stored?.already_linked ?? 0,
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
  const rows: GuardianCsvRow[] = [];
  for (const r of storedRows) {
    const line = typeof r.line === "number" ? r.line : 0;
    const checked = validateGuardianRow({
      admission_no: r.admission_no ?? "",
      guardian_name: r.guardian_name ?? "",
      relationship: r.relationship ?? "",
      phone: r.phone ?? "",
      alt_phone: r.alt_phone ?? "",
      email: r.email ?? "",
      pays_fees: r.is_primary_payer ? "yes" : "no",
    });
    if (!checked.value) throw validationError(`Row on line ${line} failed validation on apply: ${checked.messages.join("; ")}`);
    rows.push({ line, ...checked.value });
  }
  const plan = await planGuardianImport(tx, input.tenantId, rows);
  const first = plan.errors[0];
  if (first) {
    throw conflict(`The school's records changed since the preview (line ${first.line}: ${first.message}); preview the file again`);
  }

  let linksCreated = 0;
  for (const g of plan.newGuardians) {
    const made = await createGuardian(tx, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      full_name: g.full_name,
      phone: g.phone,
      alt_phone: g.alt_phone,
      email: g.email,
      learners: g.learners,
      ip: input.ip ?? null,
    });
    linksCreated += made.links.length;
  }
  for (const l of plan.existingLinks) {
    await addGuardianLink(tx, {
      tenantId: input.tenantId,
      guardianId: l.guardian_id,
      actorUserId: input.actorUserId,
      link: { learner_id: l.learner_id, relationship: l.relationship, is_primary_payer: l.is_primary_payer },
      ip: input.ip ?? null,
    });
    linksCreated++;
  }

  const result = {
    guardians_created: plan.newGuardians.length,
    links_created: linksCreated,
    already_linked: plan.summary.already_linked,
  };
  // Raw names, phone numbers and e-mail addresses are dropped once the batch is applied; the counts stay.
  const redacted = {
    redacted: true,
    redacted_at: new Date().toISOString(),
    row_count: row.row_count,
    valid_count: row.valid_count,
    error_count: row.error_count,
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
    [input.tenantId, input.importId, result.guardians_created, input.actorUserId, JSON.stringify(redacted)],
  );
  await recordSecurityEvent(tx, {
    eventType: "import.guardians.applied",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip ?? null,
    detail: {
      importId: input.importId,
      payloadSha256: row.payload_sha256,
      rowCount: row.row_count,
      guardiansCreated: result.guardians_created,
      linksCreated: result.links_created,
      alreadyLinked: result.already_linked,
    },
  });
  return { import_id: input.importId, ...result, replayed: false };
}
