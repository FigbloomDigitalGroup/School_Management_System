import { describe, expect, it } from "vitest";
import type { GuardianImportPreview, GuardianImportRow } from "@figbloom/shared";
import { canImport, errorsNote, noticeLines, nothingToAdd, outcomeBadge, planLines, readyLine, resultMessage } from "./GuardianImportView";

const SUMMARY = { guardians_to_create: 0, links_to_create: 0, existing_guardians_linked: 0, already_linked: 0, without_email: 0, without_any_contact: 0 };
const preview = (over: Partial<GuardianImportPreview> = {}, summary: Partial<GuardianImportPreview["summary"]> = {}): GuardianImportPreview => ({
  import_id: "imp-1", row_count: 4, valid_count: 4, error_count: 0, errors_truncated: false, errors: [], sample_valid: [],
  ...over, summary: { ...SUMMARY, ...summary },
});

describe("planLines", () => {
  it("says what the import would do, one sentence for each thing that is not zero", () => {
    expect(planLines(preview({}, { guardians_to_create: 3, links_to_create: 4 }))).toEqual([
      "3 new guardians will be added.",
      "4 links between guardians and learners will be made.",
    ]);
    expect(planLines(preview({}, { guardians_to_create: 1, links_to_create: 1 }))).toEqual(["1 new guardian will be added.", "1 link between guardians and learners will be made."]);
  });

  it("tells guardians already on file and rows already there apart, and says the first are not changed", () => {
    expect(planLines(preview({}, { links_to_create: 2, existing_guardians_linked: 2, already_linked: 1 }))).toEqual([
      "2 links between guardians and learners will be made.",
      "2 guardians already on file get another learner; their details are not changed.",
      "1 row is already there and left as it is.",
    ]);
    expect(planLines(preview({}, { links_to_create: 1, existing_guardians_linked: 1, already_linked: 3 }))).toEqual([
      "1 link between guardians and learners will be made.",
      "1 guardian already on file gets another learner; their details are not changed.",
      "3 rows are already there and left as they are.",
    ]);
  });

  it("is empty for a file that adds nothing", () => {
    expect(planLines(preview())).toEqual([]);
  });
});

describe("noticeLines", () => {
  it("warns about new guardians who cannot be invited by e-mail, and who cannot be reached at all", () => {
    expect(noticeLines(preview({}, { guardians_to_create: 3, without_email: 3, without_any_contact: 1 }))).toEqual([
      "3 new guardians have no e-mail address, so cannot be invited by e-mail.",
      "1 new guardian has neither an e-mail address nor a phone number.",
    ]);
    expect(noticeLines(preview({}, { guardians_to_create: 1, without_email: 1 }))).toEqual(["1 new guardian has no e-mail address, so cannot be invited by e-mail."]);
    expect(noticeLines(preview({}, { guardians_to_create: 2 }))).toEqual([]);
  });
});

describe("readyLine and errorsNote", () => {
  it("says every row is ready, or how many need fixing and that nothing is imported until they are", () => {
    expect(readyLine(preview())).toBe("All 4 rows ready to import.");
    expect(readyLine(preview({ row_count: 1, valid_count: 1 }))).toBe("All 1 row ready to import.");
    expect(readyLine(preview({ row_count: 12, valid_count: 1, error_count: 11 }))).toBe(
      "1 of 12 rows ready · 11 need fixing (fix the file and choose it again; nothing is imported until every row is right).",
    );
  });

  it("says when only the first problems are listed", () => {
    expect(errorsNote(preview({ error_count: 2, valid_count: 2, errors: [{ line: 2, message: "a" }, { line: 3, message: "b" }] }))).toBeNull();
    expect(errorsNote(preview({ error_count: 250, valid_count: 0, row_count: 250, errors_truncated: true, errors: Array.from({ length: 100 }, (_, i) => ({ line: i + 2, message: "x" })) }))).toBe(
      "Showing the first 100 of 250 problems.",
    );
  });
});

describe("canImport and nothingToAdd", () => {
  it("allows an import only for a file with no problems that has something to add", () => {
    expect(canImport(null)).toBe(false);
    expect(canImport(preview({}, { links_to_create: 2 }))).toBe(true);
    expect(canImport(preview({ error_count: 1, valid_count: 3 }, { links_to_create: 2 }))).toBe(false);
    expect(canImport(preview({}, { already_linked: 4 }))).toBe(false);
  });

  it("explains a file that is all already there, and keeps quiet otherwise", () => {
    expect(nothingToAdd(preview({}, { already_linked: 4 }))).toBe("Every row is already there: there is nothing to add.");
    expect(nothingToAdd(preview({}, { links_to_create: 1 }))).toBeNull();
    expect(nothingToAdd(preview({ error_count: 1, valid_count: 3 }))).toBeNull();
  });
});

describe("outcomeBadge and resultMessage", () => {
  it("names each outcome a row can have", () => {
    const outcomes: GuardianImportRow["outcome"][] = ["create", "link_new", "link_existing", "already_linked"];
    expect(outcomes.map((o) => outcomeBadge(o).label)).toEqual(["New guardian", "Same guardian, another learner", "Guardian on file", "Already linked"]);
    expect(outcomeBadge("already_linked").tone).toBe("muted");
  });

  it("reports what was done, and that a replay did nothing new", () => {
    expect(resultMessage({ import_id: "i", guardians_created: 3, links_created: 4, already_linked: 0 })).toBe("Imported 3 new guardians and 4 links to learners.");
    expect(resultMessage({ import_id: "i", guardians_created: 1, links_created: 1, already_linked: 0 })).toBe("Imported 1 new guardian and 1 link to learners.");
    expect(resultMessage({ import_id: "i", guardians_created: 0, links_created: 2, already_linked: 1 })).toBe("Imported 2 links to learners.");
    expect(resultMessage({ import_id: "i", guardians_created: 3, links_created: 4, already_linked: 0, replayed: true })).toBe("This file was already imported.");
  });
});
