import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ClassGroup, Subject, Term } from "@figbloom/shared";
import {
  ARCHIVE_CLASS_BODY, ArchivedClassesView, ArchivedSubjectsView, RESTORED_CLASS_NOTE, TermsOfYearView, archiveSubjectConfirm, archiveTermConfirm, archivedClassesLabel,
  archivedSubjectsLabel, restoreClassConfirm,
} from "./ArchiveRestoreView";

const cls = (id: string, name: string): ClassGroup => ({
  id, tenant_id: "t", name, level: "secondary", form_level: 2, pathway: null, stream: null, class_teacher_id: null, room: null,
});
const subject = (id: string, name: string, code: string): Subject => ({
  id, tenant_id: "t", name, code, is_core: true, level: null, min_form_level: null, max_form_level: null, learning_area_id: null,
});
const term = (id: string, name: string, is_current: boolean): Term => ({
  id, tenant_id: "t", name, year: 2026, index: 1, starts_on: "2026-05-01", ends_on: "2026-08-01", is_current, academic_year_id: "y",
});
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

describe("what a person reads before archiving or restoring", () => {
  it("archiving a subject says what ends, what is kept, that the code stays taken, and that it cannot be undone", () => {
    const c = archiveSubjectConfirm("Woodwork");
    expect(c.title).toBe("Archive Woodwork?");
    expect(c.confirmLabel).toBe("Archive");
    expect(c.danger).toBe(true);
    expect(c.body).toMatch(/teachers are taken off it in every class/);
    expect(c.body).toMatch(/timetable periods are removed/);
    expect(c.body).toMatch(/Exams, marks, homework, materials and report cards .* are kept/);
    expect(c.body).toMatch(/code stays taken/);
    expect(c.body).toMatch(/cannot be undone/);
  });

  it("archiving a term says it is for a mistake, what refuses it, and that it cannot be undone", () => {
    const c = archiveTermConfirm("Term 4, 2026");
    expect(c.title).toBe("Archive Term 4, 2026?");
    expect(c.danger).toBe(true);
    expect(c.body).toMatch(/made by mistake/);
    expect(c.body).toMatch(/current one/);
    expect(c.body).toMatch(/fees, marks, registers, homework/);
    expect(c.body).toMatch(/cannot be undone/);
  });

  it("restoring a class is not a danger, and says the teachers and learners are not put back", () => {
    const c = restoreClassConfirm("Form 2 East");
    expect(c.title).toBe("Restore Form 2 East?");
    expect(c.confirmLabel).toBe("Restore");
    expect(c.danger).toBeUndefined();
    expect(c.body).toMatch(/teachers and learners are not put back/);
    expect(RESTORED_CLASS_NOTE).toMatch(/teachers/);
    expect(RESTORED_CLASS_NOTE).toMatch(/learners/);
  });

  it("archiving a class now points to the way back instead of saying it cannot return", () => {
    expect(ARCHIVE_CLASS_BODY).toMatch(/Archived classes/);
    expect(ARCHIVE_CLASS_BODY).not.toMatch(/cannot be brought back/);
    expect(ARCHIVE_CLASS_BODY).toMatch(/still has learners cannot be archived/);
  });

  it("the toggles show a count once it is known", () => {
    expect(archivedClassesLabel(null)).toBe("Archived classes");
    expect(archivedClassesLabel(3)).toBe("Archived classes (3)");
    expect(archivedSubjectsLabel(null)).toBe("Archived subjects");
    expect(archivedSubjectsLabel(0)).toBe("Archived subjects (0)");
  });
});

describe("the archived classes list", () => {
  it("says so when there are none", () => {
    expect(html(createElement(ArchivedClassesView, { classes: [], busyId: null, onRestore: () => undefined }))).toContain("No archived classes this year.");
  });

  it("lists each class with its year and a Restore control named after it", () => {
    const out = html(createElement(ArchivedClassesView, { classes: [cls("a", "Form 2 East"), cls("b", "Form 2 West")], busyId: null, onRestore: () => undefined }));
    expect(out).toContain("Form 2 East");
    expect(out).toContain("Form 2 West");
    expect(out).toContain("Form 2");
    expect(out).toContain('aria-label="Restore Form 2 East"');
    expect(out).toContain('aria-label="Restore Form 2 West"');
    expect(out.match(/>Restore</g)).toHaveLength(2);
    expect(out).not.toContain(' disabled=""');
  });

  it("while one is being restored, that row says so and every Restore is disabled (no second click)", () => {
    const out = html(createElement(ArchivedClassesView, { classes: [cls("a", "Form 2 East"), cls("b", "Form 2 West")], busyId: "a", onRestore: () => undefined }));
    expect(out).toContain("Restoring…");
    expect(out.match(/ disabled=""/g)).toHaveLength(2);
    expect(out.match(/>Restore</g)).toHaveLength(1);
  });
});

describe("the archived subjects list", () => {
  it("says so when there are none", () => {
    expect(html(createElement(ArchivedSubjectsView, { subjects: [] }))).toContain("No archived subjects.");
  });

  it("lists names and codes, explains the records are kept and the codes stay taken, and offers no control", () => {
    const out = html(createElement(ArchivedSubjectsView, { subjects: [subject("s", "Woodwork", "WW"), subject("t", "Agriculture", "AGR")] }));
    expect(out).toContain("Woodwork");
    expect(out).toContain("WW");
    expect(out).toContain("Agriculture");
    expect(out).toMatch(/Their codes stay taken/);
    expect(out).not.toContain("<button");
  });
});

describe("the terms of this year", () => {
  it("shows nothing when the year has no term", () => {
    expect(html(createElement(TermsOfYearView, { terms: [], busyId: null, onArchive: () => undefined }))).toBe("");
  });

  it("marks the current term and gives every other term an Archive control", () => {
    const out = html(createElement(TermsOfYearView, { terms: [term("a", "Term 1, 2026", false), term("b", "Term 2, 2026", true)], busyId: null, onArchive: () => undefined }));
    expect(out).toContain("2 terms this year");
    expect(out).toContain("Current");
    expect(out).toContain('aria-label="Archive Term 1, 2026"');
    expect(out).not.toContain('aria-label="Archive Term 2, 2026"');
    expect(out).toContain("01 May 2026");
    expect(out).toContain("01 Aug 2026");
    expect(out).toMatch(/refused for the current term and for a term that has fees, marks, registers or homework/);
  });

  it("while one is being archived, that row says so and the others are disabled", () => {
    const out = html(createElement(TermsOfYearView, { terms: [term("a", "Term 1, 2026", false), term("c", "Term 3, 2026", false)], busyId: "c", onArchive: () => undefined }));
    expect(out).toContain("Archiving…");
    expect(out.match(/ disabled=""/g)).toHaveLength(2);
  });
});

describe("the screens use them", () => {
  const read = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

  it("Classes archives with the new wording and lists the archived classes below the table", () => {
    const src = read("Classes.tsx");
    expect(src).toContain("ArchivedClassesSection");
    expect(src).toContain("body: ARCHIVE_CLASS_BODY");
    expect(src).not.toContain("cannot be brought back yet");
  });

  it("Subjects archives a subject after asking, and lists the archived ones apart", () => {
    const src = read("Subjects.tsx");
    expect(src).toContain("archiveSubjectConfirm(subject.name)");
    expect(src).toContain("canArchive={caps.archiveSubject}");
    expect(src).toContain("ArchivedSubjectsSection");
  });

  it("School settings lists the year's terms in the term step", () => {
    expect(read("TermSetup.tsx")).toContain("TermsOfYearSection");
  });
});
