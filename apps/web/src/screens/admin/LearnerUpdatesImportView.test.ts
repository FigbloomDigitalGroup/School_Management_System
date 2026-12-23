import { describe, expect, it } from "vitest";
import { LEARNER_UPDATES_MAX_CHANGES, type LearnerUpdatesImportPreview, type LearnerUpdatesImportResult } from "@figbloom/shared";
import {
  APPLYING_NOTE, applyFailureText, applyLabel, canImport, changesLine, errorLines, errorsNote, groupsLine, messageLine, modeText, noticeLines, noticesNote, nothingToChange,
  oldSystemFileText, otherGroupsNote, readyLine, resultMessage, sampleNote, summaryLines, unknownColumnsText,
} from "./LearnerUpdatesImportView";
import { parseCsvText } from "../../lib/oldSystem/tableFiles";
import { recogniseOldFile } from "../../lib/oldSystem/oldSystemFiles";

const SUMMARY = { learners_changed: 0, unchanged_rows: 0, details_changed: 0, class_placed: 0, bus_set: 0, activities_added: 0, houses_allocated: 0 };
const preview = (over: Partial<LearnerUpdatesImportPreview> = {}, summary: Partial<LearnerUpdatesImportPreview["summary"]> = {}): LearnerUpdatesImportPreview => ({
  import_id: "imp-1", row_count: 4, valid_count: 4, error_count: 0, errors_truncated: false, errors: [], notices_truncated: false, notices: [],
  groups: ["bus"], sample: [], ...over, summary: { ...SUMMARY, ...summary },
});
const result = (over: Partial<LearnerUpdatesImportResult> = {}): LearnerUpdatesImportResult => ({ import_id: "imp-1", ...SUMMARY, ...over });

describe("summaryLines", () => {
  it("says each thing that changes in plain words, and leaves out what is zero", () => {
    expect(summaryLines(SUMMARY)).toEqual([]);
    expect(summaryLines({ ...SUMMARY, details_changed: 12, class_placed: 8, bus_set: 30, activities_added: 15, houses_allocated: 4 })).toEqual([
      "12 learners' details", "8 placed in a class", "30 put on a bus", "15 activity places", "4 given a bed",
    ]);
    expect(summaryLines({ ...SUMMARY, bus_set: 30 })).toEqual(["30 put on a bus"]);
  });

  it("uses the singular for one", () => {
    expect(summaryLines({ ...SUMMARY, details_changed: 1, activities_added: 1 })).toEqual(["1 learner's details", "1 activity place"]);
  });

  it("reads an apply result the same way", () => {
    expect(summaryLines(result({ bus_set: 3, learners_changed: 3 }))).toEqual(["3 put on a bus"]);
  });
});

describe("groupsLine and otherGroupsNote", () => {
  it("names the groups the file has, in the order of the template", () => {
    expect(groupsLine(preview({ groups: ["bus"] }))).toBe("The file has columns for bus.");
    expect(groupsLine(preview({ groups: ["house", "details"] }))).toBe("The file has columns for learner details and boarding house.");
    expect(groupsLine(preview({ groups: ["activities", "bus", "class", "details", "house"] }))).toBe(
      "The file has columns for learner details, class, bus, activities and boarding house.",
    );
    expect(groupsLine(preview({ groups: [] }))).toBe("The file has no columns to update.");
  });

  it("warns, in the bus dialog only, that other columns are applied too", () => {
    expect(otherGroupsNote("bus", preview({ groups: ["bus"] }))).toBeNull();
    expect(otherGroupsNote("bus", preview({ groups: ["bus", "class", "activities"] }))).toBe(
      "This file also has columns for class and activities. Those are updated too, as the list below says.",
    );
    expect(otherGroupsNote("all", preview({ groups: ["bus", "class"] }))).toBeNull();
  });
});

describe("readyLine and changesLine", () => {
  it("says every row is ready, or how many need fixing and that nothing is changed until they are", () => {
    expect(readyLine(preview())).toBe("All 4 rows ready to import.");
    expect(readyLine(preview({ row_count: 1, valid_count: 1 }))).toBe("All 1 row ready to import.");
    expect(readyLine(preview({ row_count: 12, valid_count: 1, error_count: 11 }))).toBe(
      "1 of 12 rows ready · 11 need fixing (fix the file and choose it again; nothing is changed until every row is right).",
    );
  });

  it("says how many learners will be updated, and how many rows change nothing", () => {
    expect(changesLine(preview({}, { learners_changed: 3 }))).toBe("3 learners will be updated.");
    expect(changesLine(preview({}, { learners_changed: 1, unchanged_rows: 1 }))).toBe("1 learner will be updated. 1 row has nothing to change.");
    expect(changesLine(preview({}, { learners_changed: 2, unchanged_rows: 5 }))).toBe("2 learners will be updated. 5 rows have nothing to change.");
  });

  it("says nothing of changes for a file that has a problem or changes nothing", () => {
    expect(changesLine(preview({ error_count: 1, valid_count: 3 }, { learners_changed: 3 }))).toBeNull();
    expect(changesLine(preview({}, { unchanged_rows: 4 }))).toBeNull();
  });
});

describe("errors and notices", () => {
  it("puts the line first, and calls line 0 the whole file", () => {
    expect(messageLine({ line: 7, message: "route Kahawa Road is not a route in this school" })).toBe("Line 7: route Kahawa Road is not a route in this school");
    expect(messageLine({ line: 0, message: "joining a paid activity does not add a charge to an invoice already billed" })).toBe(
      "Whole file: joining a paid activity does not add a charge to an invoice already billed",
    );
  });

  it("lists the errors and the notices, each in its own list, in the API's order", () => {
    const p = preview({
      error_count: 2, valid_count: 2,
      errors: [{ line: 3, message: "a" }, { line: 9, message: "b" }],
      notices: [{ line: 0, message: "n0" }, { line: 5, message: "n5" }],
    });
    expect(errorLines(p)).toEqual(["Line 3: a", "Line 9: b"]);
    expect(noticeLines(p)).toEqual(["Whole file: n0", "Line 5: n5"]);
    expect(noticeLines(preview())).toEqual([]);
  });

  it("says when only the first problems are listed", () => {
    expect(errorsNote(preview({ error_count: 2, valid_count: 2, errors: [{ line: 2, message: "a" }, { line: 3, message: "b" }] }))).toBeNull();
    expect(errorsNote(preview({ error_count: 250, valid_count: 0, row_count: 250, errors_truncated: true, errors: Array.from({ length: 100 }, (_, i) => ({ line: i + 2, message: "x" })) }))).toBe(
      "Showing the first 100 of 250 problems.",
    );
  });

  it("says when only the first notices are listed", () => {
    expect(noticesNote(preview({ notices: [{ line: 2, message: "a" }] }))).toBeNull();
    expect(noticesNote(preview({ notices_truncated: true, notices: Array.from({ length: 100 }, (_, i) => ({ line: i + 2, message: "x" })) }))).toBe(
      "Showing the first 100 notices; there are more.",
    );
  });

  it("says when the first rows are only some of the learners that change", () => {
    const sample = Array.from({ length: 20 }, (_, i) => ({ line: i + 2, admission_no: String(i), full_name: "x", changes: ["Bus: Route 2"] }));
    expect(sampleNote(preview({ sample }, { learners_changed: 20 }))).toBeNull();
    expect(sampleNote(preview({ sample }, { learners_changed: 87 }))).toBe("The first 20 of 87 learners that change are shown.");
  });
});

describe("canImport and nothingToChange", () => {
  it("allows an import only for a file with no problems that changes at least one learner", () => {
    expect(canImport(null)).toBe(false);
    expect(canImport(preview({}, { learners_changed: 2 }))).toBe(true);
    expect(canImport(preview({ error_count: 1, valid_count: 3 }, { learners_changed: 2 }))).toBe(false);
    expect(canImport(preview({}, { unchanged_rows: 4 }))).toBe(false);
  });

  it("is not tipped over by notices: they do not stop an import", () => {
    expect(canImport(preview({ notices: [{ line: 4, message: "already in Grade 4" }] }, { learners_changed: 1 }))).toBe(true);
  });

  it("explains a file that is all as the school already has it, and keeps quiet otherwise", () => {
    expect(nothingToChange(preview({}, { unchanged_rows: 4 }))).toBe("Every row is already as the file says: there is nothing to change.");
    expect(nothingToChange(preview({}, { learners_changed: 1 }))).toBeNull();
    expect(nothingToChange(preview({ error_count: 1, valid_count: 3 }))).toBeNull();
  });
});

describe("modes", () => {
  it("has a title and template file for each", () => {
    expect(modeText("all").title).toBe("Update learners from CSV");
    expect(modeText("all").templateFile).toBe("learner-updates-template.csv");
    expect(modeText("bus").title).toBe("Import bus riders");
    expect(modeText("bus").templateFile).toBe("bus-riders-template.csv");
  });

  it("gives the rules of the owner's decisions, and in the bus dialog only those about the bus", () => {
    const all = modeText("all").rules.join("\n");
    for (const part of ["blank", "already be in the school", "must already exist", "only to a learner who has none", "only added", "Boarders are not put on a bus", "Health information is not imported", "1,000 rows", `${LEARNER_UPDATES_MAX_CHANGES} changes per file`, "refused: split it"]) {
      expect(all).toContain(part);
    }
    const bus = modeText("bus").rules.join("\n");
    for (const part of ["route", "must already exist", "Boarders are not put on a bus", "no fare band", "1,000 rows", `${LEARNER_UPDATES_MAX_CHANGES} changes per file`, "split it"]) expect(bus).toContain(part);
    expect(bus).not.toContain("Health");
    expect(bus).not.toContain("Activities are only added");
    expect(bus).not.toContain("boarding house");
  });
});

describe("the limits", () => {
  it("say the number of changes the API allows in one file (500), and that a bigger file is refused", () => {
    expect(LEARNER_UPDATES_MAX_CHANGES).toBe(500);
    expect(modeText("all").rules.join("\n")).toContain(
      "at most 1,000 rows and 500 changes per file (a change is a learner's details, a class place, a bus assignment, each activity added, or a bed). A bigger file is refused: split it, for example one file per class.",
    );
    expect(modeText("bus").rules.join("\n")).not.toContain("2,000");
    expect(modeText("all").rules.join("\n")).not.toContain("2,000");
  });

  it("tells the person that a big file can take up to two minutes to apply", () => {
    expect(APPLYING_NOTE).toContain("two minutes");
  });
});

describe("applyLabel", () => {
  it("names the button for the mode, and counts what will be done", () => {
    expect(applyLabel("all", null, false)).toBe("Update learners");
    expect(applyLabel("bus", null, false)).toBe("Import bus riders");
    expect(applyLabel("all", preview({}, { learners_changed: 12 }), false)).toBe("Update 12 learners");
    expect(applyLabel("all", preview({}, { learners_changed: 1 }), false)).toBe("Update 1 learner");
    expect(applyLabel("bus", preview({ groups: ["bus"] }, { learners_changed: 30, bus_set: 30 }), false)).toBe("Import 30 bus riders");
    expect(applyLabel("bus", preview({ groups: ["bus"] }, { learners_changed: 1, bus_set: 1 }), false)).toBe("Import 1 bus rider");
  });

  it("falls back to the plain name while there is nothing to apply, and says what is happening while it works", () => {
    expect(applyLabel("all", preview({ error_count: 1, valid_count: 3 }, { learners_changed: 3 }), false)).toBe("Update learners");
    expect(applyLabel("bus", preview({}, { unchanged_rows: 4 }), false)).toBe("Import bus riders");
    expect(applyLabel("all", preview({}, { learners_changed: 3 }), true)).toBe("Updating…");
    expect(applyLabel("bus", preview({}, { learners_changed: 3 }), true)).toBe("Importing…");
  });

  it("calls a bus file that has other columns an update of learners, not of riders", () => {
    expect(applyLabel("bus", preview({ groups: ["bus", "class"] }, { learners_changed: 5, bus_set: 3, class_placed: 2 }), false)).toBe("Update 5 learners");
  });
});

describe("applyFailureText", () => {
  it("tells a school that moved on since the check to choose the file again", () => {
    for (const mode of ["all", "bus"] as const) {
      const text = applyFailureText(mode, 409, "The school's records changed since the preview (line 2: learner 4501 is archived); preview the file again");
      expect(text).toContain("changed since the file was checked");
      expect(text).toContain("Choose the file again");
      expect(text).toContain("nothing was updated");
      // the API's own words about lines are not repeated: the file is checked again anyway
      expect(text).not.toContain("learner 4501");
    }
  });

  it("gives any other failure in the API's words", () => {
    expect(applyFailureText("all", 403, "Only the person who checked the file can import it.")).toBe("Update failed: Only the person who checked the file can import it.");
    expect(applyFailureText("bus", null, "The server took too long to answer. Try again.")).toBe("Import failed: The server took too long to answer. Try again.");
  });
});

describe("resultMessage", () => {
  it("reports what was done, in the words of the summary", () => {
    expect(resultMessage(result({ learners_changed: 25, details_changed: 12, class_placed: 8, bus_set: 30, activities_added: 15, houses_allocated: 4 }))).toBe(
      "Updated 25 learners: 12 learners' details, 8 placed in a class, 30 put on a bus, 15 activity places, 4 given a bed.",
    );
    expect(resultMessage(result({ learners_changed: 1, bus_set: 1 }))).toBe("Updated 1 learner: 1 put on a bus.");
  });

  it("says that a replay did nothing new, and that nothing changed when nothing did", () => {
    expect(resultMessage(result({ learners_changed: 25, bus_set: 25, replayed: true }))).toBe("This file was already imported.");
    expect(resultMessage(result())).toBe("Nothing needed changing.");
  });
});

describe("unknownColumnsText", () => {
  // The old system's transport report with ADM renamed admission_no, as a school saved it (BOM and all): the API names only "student name".
  const header = ["\uFEFFadmission_no", "Student Name", "Class (Billed)", "Route / Stage", "Way", "Invoiced", "Paid", "Balance", "%"];

  it("names every column the import does not read, as the file spells them, and says what to do", () => {
    const text = unknownColumnsText("bus", header, "Unsupported CSV header column: student name");
    expect(text).toBe(
      'This file has columns this import doesn\'t read: "Student Name", "Class (Billed)", "Route / Stage", "Way", "Invoiced", "Paid", "Balance" and "%". It reads admission_no, route, stop and trip (the template has them). Delete the other columns and choose the file again. Nothing was changed.',
    );
    expect(text).not.toContain("admission_no\"");
  });

  it("in the People dialog points to the template; one column is said in the singular; columns it reads are never named", () => {
    expect(unknownColumnsText("all", ["admission_no", "Route", "Mobile", "full_name"], "Unsupported CSV header column: mobile")).toBe(
      'This file has a column this import doesn\'t read: "Mobile". Download the template to see the columns it reads. Delete the other column and choose the file again. Nothing was changed.',
    );
  });

  it("keeps the API's health note, counts the columns past eight, and falls back to the API's column when the header says nothing", () => {
    expect(unknownColumnsText("all", ["admission_no", "allergies"], "Unsupported CSV header column: allergies (health information is not imported)")).toContain(
      '"allergies". Health information is not imported. Download the template',
    );
    const many = ["admission_no", ...Array.from({ length: 10 }, (_, i) => `x${i + 1}`)];
    expect(unknownColumnsText("bus", many, "Unsupported CSV header column: x1")).toContain('"x7", "x8" and 2 more.');
    expect(unknownColumnsText("bus", [], "Unsupported CSV header column: student name")).toContain('doesn\'t read: "student name".');
  });

  it("leaves any other message as it is", () => {
    expect(unknownColumnsText("bus", header, "CSV header missing required column: admission_no")).toBe("CSV header missing required column: admission_no");
    expect(unknownColumnsText("bus", header, "The server took too long to answer. Try again.")).toBe("The server took too long to answer. Try again.");
  });
});

describe("oldSystemFileText", () => {
  it("says the old system's transport report is read by Import from the old system, which matches stages to routes and stops", () => {
    const text = oldSystemFileText("transport", true);
    expect(text).toContain("old system's transport report");
    expect(text).toContain("match each stage to a route and stop");
    expect(text).toMatch(/Nothing was changed\.$/);
    expect(text).not.toContain("ask an administrator");
  });

  it("names each of the old system's files, and tells someone who cannot open People who can", () => {
    expect(oldSystemFileText("students", true)).toContain("students and parents list");
    expect(oldSystemFileText("ledger", true)).toContain("invoice ledger");
    expect(oldSystemFileText("transport", false)).toMatch(/on the People page: ask an administrator who can open People\.$/);
  });

  it("the file from the screenshot is recognised by its header alone (what the dialog reads before sending anything)", () => {
    const csv = '\uFEFFadmission_no,Student Name,Class (Billed),Route / Stage,Way,Invoiced,Paid,Balance,%\r\nTST-1,Test Learner,Grade 5,"STAGE A,STAGE B",Both Ways,4000,0,4000,0\r\nGRAND TOTALS,,,,,4000,0,4000,0\r\n';
    expect(recogniseOldFile([parseCsvText(csv)[0]!])).toBe("transport");
    // the template and any Figbloom update file are not the old system's
    expect(recogniseOldFile([parseCsvText("admission_no,route,stop,trip\r\n4501,Route 2,Kahawa,two way")[0]!])).toBeNull();
    expect(recogniseOldFile([parseCsvText("admission_no,full_name,class,route,stop,trip,activities,house,bed")[0]!])).toBeNull();
  });
});
