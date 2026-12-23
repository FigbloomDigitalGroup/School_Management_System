import { describe, expect, it } from "vitest";
import { NO_CLASS_KEY, NO_CLASS_LABEL, classKeyOf, classLabelOf, classNeighbours, classPagesOf, pickedClass } from "./classPages";

const rows = (...classes: string[]) => classes.map((cls, i) => ({ id: `r${i}`, cls }));

describe("classPagesOf", () => {
  it("makes a page per class the rows are in, Grade 2 before Grade 10, with each class's count", () => {
    const pages = classPagesOf(rows("Grade 10", "Grade 2", "Grade 10", "PP1"), (r) => classKeyOf(r.cls));
    expect(pages).toEqual([
      { key: "Grade 2", label: "Grade 2", count: 1 },
      { key: "Grade 10", label: "Grade 10", count: 2 },
      { key: "PP1", label: "PP1", count: 1 },
    ]);
  });

  it("puts learners with no class (blank or a dash) on one No class page, last", () => {
    const pages = classPagesOf(rows("—", "Grade 1", "", "  "), (r) => classKeyOf(r.cls));
    expect(pages.map((p) => [p.key, p.label, p.count])).toEqual([["Grade 1", "Grade 1", 1], [NO_CLASS_KEY, NO_CLASS_LABEL, 3]]);
  });

  it("with the school's classes keeps their order and shows a class with nobody in it yet", () => {
    const classes = [{ key: "c-pp1", label: "PP1" }, { key: "c-g1", label: "Grade 1" }, { key: "c-g2", label: "Grade 2" }];
    const learners = [{ classId: "c-g1" }, { classId: "c-g1" }, { classId: "" }, { classId: "c-old" }];
    expect(classPagesOf(learners, (l) => l.classId, classes)).toEqual([
      { key: "c-pp1", label: "PP1", count: 0 },
      { key: "c-g1", label: "Grade 1", count: 2 },
      { key: "c-g2", label: "Grade 2", count: 0 },
      // a class a row names that is not among the school's classes still gets its page, then No class last
      { key: "c-old", label: "c-old", count: 1 },
      { key: NO_CLASS_KEY, label: NO_CLASS_LABEL, count: 1 },
    ]);
  });

  it("has no page for an empty list", () => {
    expect(classPagesOf([], () => "x")).toEqual([]);
  });
});

describe("pickedClass", () => {
  const pages = classPagesOf(rows("Grade 1", "Grade 2"), (r) => r.cls);
  it("keeps a class the list has", () => expect(pickedClass(pages, "Grade 2")).toBe("Grade 2"));
  it("falls back to all classes for one it does not have (another term, another search)", () => expect(pickedClass(pages, "Grade 9")).toBeNull());
  it("stays on all classes", () => expect(pickedClass(pages, null)).toBeNull());
});

describe("classNeighbours", () => {
  const pages = classPagesOf(rows("Grade 1", "Grade 2", "Grade 3"), (r) => r.cls);
  it("names the class before and after", () => {
    const n = classNeighbours(pages, "Grade 2");
    expect([n.at, n.previous?.label, n.next?.label]).toEqual([1, "Grade 1", "Grade 3"]);
  });
  it("has no previous on the first class and no next on the last", () => {
    expect(classNeighbours(pages, "Grade 1").previous).toBeNull();
    expect(classNeighbours(pages, "Grade 3").next).toBeNull();
  });
  it("has neither on all classes", () => expect(classNeighbours(pages, null)).toEqual({ at: -1, previous: null, next: null }));
});

describe("classLabelOf", () => {
  const pages = classPagesOf([{ c: "id-1" }], (r) => r.c, [{ key: "id-1", label: "Grade 4 East" }]);
  it("names a class by its page", () => expect(classLabelOf(pages, "id-1")).toBe("Grade 4 East"));
  it("calls no class No class", () => expect(classLabelOf(pages, NO_CLASS_KEY)).toBe(NO_CLASS_LABEL));
});
