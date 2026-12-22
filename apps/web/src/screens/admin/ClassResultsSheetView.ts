import { buildReportCards, defaultReportCardOptions, gradeFor, type GradingSchemeId, type MarkAbsence, type ReportCardData } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";

/**
 * The class results sheet (broadsheet / merit list) for one published exam: a row per learner, a column per subject, then total, mean, grade
 * and class position. Every number is worked out by the same function that prepares the report cards (`buildReportCards`: a subject's whole-number
 * percentage, the learner's total and mean, the grade and points of the scheme, the class mean of each subject and the position), so this sheet and
 * a report card of the same single exam can not disagree. Nothing here fetches; the page loads the papers, the roster and the marks.
 *
 * Positions: learners with the same mean share a place and the next place is skipped (1, 2, 2, 4), the rule of `rankByMean` on the report cards.
 */

export interface SheetPaper {
  subjectId: string;
  subjectName: string;
  /** The paper's total (the API's `max_score`). */
  outOf: number;
  status: "draft" | "published" | "closed";
}

export interface SheetLearner { id: string; name: string; admissionNo: string }

/** What is stored for one learner on one paper: a score, or no score with a reason. A learner with no row at all has no entry in the map. */
export interface SheetMark { score: number | null; absence: MarkAbsence | null }

export interface ClassSheetInput {
  className: string;
  termLabel: string;
  examName: string;
  scheme: GradingSchemeId;
  /** Every paper of the exam for this class, drafts included (a draft is named in the note, never counted). */
  papers: readonly SheetPaper[];
  learners: readonly SheetLearner[];
  /** subject id -> learner id -> the stored mark. Only papers that are out (published or closed) are looked at. */
  marks: ReadonlyMap<string, ReadonlyMap<string, SheetMark>>;
  showPosition: boolean;
}

export interface SheetSubject { id: string; name: string; code: string; classMean: number | null }

export interface SheetRow {
  learnerId: string;
  name: string;
  admissionNo: string;
  /** One text per subject of the sheet, in the same order as `subjects`. */
  cells: string[];
  total: string;
  mean: string;
  grade: string;
  points: string;
  position: string;
  hasMean: boolean;
}

export interface ClassSheet {
  subjects: SheetSubject[];
  rows: SheetRow[];
  /** Learners with at least one mark (they have a mean and, when positions are on, a place). */
  ranked: number;
  /** The mean of the learners' means, whole number, or null when nobody has a mean. */
  classMean: number | null;
  /** The subjects whose paper is still a draft for this class: left out of every figure. */
  unpublished: string[];
  /** The one total every counted paper is out of, or null when the papers differ. */
  commonOutOf: number | null;
}

const DASH = "—";

/**
 * Short, unique column heads for the printed sheet: the first three letters of each name, longer where two would be the same
 * ("Biology" and "Business Studies" are BIO and BUS; two names starting "Math" become MATH and MATHS-like prefixes of enough length).
 */
export function subjectCodes(names: readonly string[]): string[] {
  const letters = names.map((n) => n.normalize("NFKD").replace(/[^A-Za-z]/g, "").toUpperCase());
  const codes = letters.map((l, i) => (l === "" ? `S${i + 1}` : l.slice(0, 3)));
  const longest = Math.max(0, ...letters.map((l) => l.length));
  for (let len = 4; len <= longest; len++) {
    const seen = new Map<string, number>();
    codes.forEach((c) => seen.set(c, (seen.get(c) ?? 0) + 1));
    let changed = false;
    codes.forEach((c, i) => {
      if ((seen.get(c) ?? 0) > 1 && letters[i]!.length >= len) { codes[i] = letters[i]!.slice(0, len); changed = true; }
    });
    if (!changed) break;
  }
  // still the same (identical names): number them so no two heads are alike
  const used = new Map<string, number>();
  return codes.map((c) => {
    const n = (used.get(c) ?? 0) + 1;
    used.set(c, n);
    return n === 1 ? c : `${c}${n}`;
  });
}

const isOut = (p: SheetPaper) => p.status !== "draft";

/** The sheet's figures, from the report cards' own rules. */
export function classSheet(input: ClassSheetInput): ClassSheet {
  const out = [...input.papers].filter(isOut).sort((a, b) => a.subjectName.localeCompare(b.subjectName) || a.subjectId.localeCompare(b.subjectId));
  const unpublished = [...new Set(input.papers.filter((p) => !isOut(p)).map((p) => p.subjectName))].sort((a, b) => a.localeCompare(b));
  const outOfs = new Set(out.map((p) => p.outOf));
  const commonOutOf = outOfs.size === 1 ? [...outOfs][0]! : null;
  const codes = subjectCodes(out.map((p) => p.subjectName));

  const marks: Parameters<typeof buildReportCards>[0]["marks"] = [];
  for (const p of out) {
    for (const l of input.learners) {
      const m = input.marks.get(p.subjectId)?.get(l.id);
      if (!m || m.score === null) continue;
      // one common total: the raw score and that total, as a report card takes them; otherwise the percentage against 100
      const score = commonOutOf !== null ? m.score : p.outOf > 0 ? (m.score / p.outOf) * 100 : 0;
      marks.push({ studentId: l.id, examId: "exam", subjectId: p.subjectId, subjectName: p.subjectName, subjectCode: p.subjectId, score });
    }
  }
  const cards = buildReportCards({
    school: { name: "", county: null, country: "", logoUrl: null, accent: "#000000" },
    term: { name: input.termLabel, year: 0, startsOn: "", endsOn: "" },
    className: input.className,
    classTeacher: null,
    scheme: input.scheme,
    exams: [{ id: "exam", name: input.examName, outOf: commonOutOf ?? 100 }],
    learners: input.learners.map((l) => ({ id: l.id, name: l.name, admissionNo: l.admissionNo })),
    marks,
    options: { ...defaultReportCardOptions(input.scheme), showPosition: input.showPosition, showAttendance: false, showFees: false, showActivities: false, nextTermBegins: null },
    today: "",
  });
  const cardOf = new Map(cards.map((c) => [c.learner.id, c]));

  const classMeanOf = (subjectId: string): number | null => {
    for (const c of cards) {
      const s = c.subjects.find((x) => x.code === subjectId);
      if (s) return s.classMean;
    }
    return null;
  };
  const subjects: SheetSubject[] = out.map((p, i) => ({ id: p.subjectId, name: p.subjectName, code: codes[i]!, classMean: classMeanOf(p.subjectId) }));

  const cellOf = (card: ReportCardData | undefined, learnerId: string, subjectId: string): string => {
    const average = card?.subjects.find((s) => s.code === subjectId)?.average ?? null;
    if (average !== null) return String(average);
    const m = input.marks.get(subjectId)?.get(learnerId);
    if (m?.absence === "missed") return "ABS";
    if (m?.absence === "excused") return "EXC";
    return DASH;
  };

  const rows: SheetRow[] = input.learners.map((l) => {
    const card = cardOf.get(l.id);
    const s = card?.summary;
    const num = (n: number | null | undefined) => (n === null || n === undefined ? DASH : String(n));
    return {
      learnerId: l.id,
      name: l.name,
      admissionNo: l.admissionNo,
      cells: subjects.map((sub) => cellOf(card, l.id, sub.id)),
      total: num(s?.total),
      mean: num(s?.mean),
      grade: s?.grade ?? DASH,
      points: num(s?.points),
      position: input.showPosition ? num(s?.position) : DASH,
      hasMean: (s?.mean ?? null) !== null,
    };
  });
  // merit order: highest mean first, no mean last, then by name (the order the report cards' results sheet uses)
  const meanOf = (r: SheetRow) => (r.hasMean ? Number(r.mean) : null);
  rows.sort((a, b) => {
    const am = meanOf(a), bm = meanOf(b);
    if (am === null || bm === null) return am === bm ? a.name.localeCompare(b.name) : am === null ? 1 : -1;
    return bm - am || a.name.localeCompare(b.name);
  });

  const means = rows.flatMap((r) => (r.hasMean ? [Number(r.mean)] : []));
  return {
    subjects,
    rows,
    ranked: means.length,
    classMean: means.length ? Math.round(means.reduce((a, b) => a + b, 0) / means.length) : null,
    unpublished,
    commonOutOf,
  };
}

export function sheetNote(sheet: ClassSheet, input: Pick<ClassSheetInput, "scheme" | "showPosition" | "learners">): string {
  const parts: string[] = [];
  parts.push(
    sheet.commonOutOf !== null
      ? `Marks are whole-number percentages of each paper (out of ${sheet.commonOutOf}), as on the report cards.`
      : "Marks are whole-number percentages of each paper's own total (the papers have different totals), as on the report cards.",
  );
  parts.push("ABS = missed the paper, EXC = excused, — = no mark entered. They are left out of the total and the mean, never counted as 0.");
  if (input.showPosition) {
    parts.push("Position is by mean: learners with the same mean share a place and the next place is skipped (1, 2, 2, 4), as on the report cards.");
  }
  parts.push(`Total is the sum of the subject marks; mean and grade are of the subjects sat${input.scheme === "kcse" ? "; points add the points of each subject grade" : ""}.`);
  if (sheet.subjects.length > 0) parts.push(`Subjects: ${sheet.subjects.map((s) => `${s.code} = ${s.name}`).join("; ")}.`);
  if (sheet.unpublished.length > 0) parts.push(`Not published yet, so left out: ${sheet.unpublished.join(", ")}.`);
  parts.push(`${sheet.ranked} of ${input.learners.length} ${input.learners.length === 1 ? "learner has" : "learners have"} a mark. Published results only.`);
  return parts.join(" ");
}

/** The sheet as a report spec (screen table, print and CSV), or null when the class has no learners or no subject is out. */
export function classSheetSpec(input: ClassSheetInput): ReportSpec<SheetRow> | null {
  const sheet = classSheet(input);
  if (input.learners.length === 0 || sheet.subjects.length === 0) return null;
  const kcse = input.scheme === "kcse";
  const columns: ReportColumn<SheetRow>[] = [
    ...(input.showPosition ? [{ key: "pos", header: "Pos", align: "right" as const, text: (r: SheetRow) => r.position }] : []),
    { key: "adm", header: "Adm no.", text: (r) => r.admissionNo },
    { key: "name", header: "Name", text: (r) => r.name },
    ...sheet.subjects.map((s, i): ReportColumn<SheetRow> => ({ key: `s:${s.id}`, header: s.code, align: "right", text: (r) => r.cells[i] ?? DASH })),
    { key: "total", header: "Total", align: "right", text: (r) => r.total },
    { key: "mean", header: "Mean", align: "right", text: (r) => r.mean },
    { key: "grade", header: "Grade", align: "center", text: (r) => r.grade },
    ...(kcse ? [{ key: "points", header: "Points", align: "right" as const, text: (r: SheetRow) => r.points }] : []),
  ];
  const totals = columns.map((c) => {
    if (c.key === "name") return "Class mean";
    if (c.key.startsWith("s:")) {
      const m = sheet.subjects.find((s) => `s:${s.id}` === c.key)?.classMean ?? null;
      return m === null ? DASH : String(m);
    }
    if (c.key === "mean") return sheet.classMean === null ? DASH : String(sheet.classMean);
    if (c.key === "grade") return sheet.classMean === null ? "" : gradeFor(sheet.classMean, input.scheme);
    return "";
  });
  return {
    title: "Class results sheet",
    subtitle: `${input.className} · ${input.examName} · ${input.termLabel}`,
    columns,
    groups: [{ rows: sheet.rows, totals }],
    note: sheetNote(sheet, input),
  };
}
