import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TeacherClassActions, mayPromoteMyClass } from "./ClassActions";

const ME = "user-me";
const html = (canPromote: boolean) =>
  renderToStaticMarkup(createElement(TeacherClassActions, { canPromote, onAttendance: () => {}, onGradebook: () => {}, onPromote: () => {} }));

describe("who gets Promote on My classes", () => {
  it("the class teacher of the class, where the Promote window exists for a teacher", () => {
    expect(mayPromoteMyClass({ class_teacher_id: ME }, ME, true)).toBe(true);
  });

  it("never a subject teacher (the class's teacher is someone else, or nobody)", () => {
    expect(mayPromoteMyClass({ class_teacher_id: "someone-else" }, ME, true)).toBe(false);
    expect(mayPromoteMyClass({ class_teacher_id: null }, ME, true)).toBe(false);
  });

  it("nobody where the window is not offered to a teacher (the Supabase build, or Promote switched off)", () => {
    expect(mayPromoteMyClass({ class_teacher_id: ME }, ME, false)).toBe(false);
  });
});

describe("the buttons at the end of a My classes row", () => {
  it("show Attendance, Gradebook and Promote for a class the teacher leads", () => {
    const out = html(true);
    expect(out).toContain("Attendance");
    expect(out).toContain("Gradebook");
    expect(out).toContain("Promote");
  });

  it("show Attendance and Gradebook only for a class the teacher only teaches a subject in", () => {
    const out = html(false);
    expect(out).toContain("Attendance");
    expect(out).toContain("Gradebook");
    expect(out).not.toContain("Promote");
  });
});
