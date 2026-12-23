import { describe, expect, it } from "vitest";
import type { AdmissionNumbering } from "@figbloom/shared";
import { addedLine, admissionFieldHint, examplePreview, importBlurbNote, numberedNote, rosterLine, statusLine } from "./AdmissionNumbersView";

const on = (o: Partial<AdmissionNumbering> = {}): AdmissionNumbering => ({
  enabled: true, configured: true, prefix: "KR-", digits: 4, next_number: 1043, next_admission_no: "KR-1043", last_admission_no: "KR-1042",
  roster_pattern: { prefix: "KR-", digits: 4, highest_number: 1042, highest_admission_no: "KR-1042", learners: 312 }, updated_at: "2026-12-23T10:00:00.000Z",
  ...o,
});
const never = on({ enabled: false, configured: false, prefix: "", next_number: 1, next_admission_no: null, last_admission_no: null, updated_at: null });

describe("automatic admission numbers on the screens", () => {
  it("the Add learner field allows a blank number only while the school gives them, and says which number it would be", () => {
    expect(admissionFieldHint(null)).toEqual({ auto: false, placeholder: "e.g. 4501", help: null });
    expect(admissionFieldHint(never).auto).toBe(false);
    expect(admissionFieldHint(on({ enabled: false })).auto).toBe(false);
    expect(admissionFieldHint(on())).toEqual({
      auto: true,
      placeholder: "Automatic: KR-1043",
      help: "Leave it blank and the learner gets KR-1043, the school's next number. Or type their own number (a transfer, an old number).",
    });
    expect(admissionFieldHint(on({ next_admission_no: null })).placeholder).toBe("Automatic");
  });

  it("the success line names the number only when the school gave it", () => {
    expect(addedLine("Wanjiku Kamau", "KR-1043")).toBe("Wanjiku Kamau added, admission number KR-1043.");
    expect(addedLine("Wanjiku Kamau", null)).toBe("Wanjiku Kamau added.");
  });

  it("the import says which numbers the blank rows got", () => {
    expect(numberedNote([])).toBe("");
    expect(numberedNote([{ admissionNo: "KR-1043" }])).toBe("1 got an automatic admission number: KR-1043.");
    expect(numberedNote([{ admissionNo: "KR-1043" }, { admissionNo: "KR-1044" }, { admissionNo: "KR-1046" }])).toBe("3 got automatic admission numbers, KR-1043 to KR-1046.");
    expect(importBlurbNote(never)).toBe("");
    expect(importBlurbNote(on())).toBe(" Leave admission_no blank and the learner gets the school's next admission number (next: KR-1043).");
  });

  it("the card's status line says what happens now", () => {
    expect(statusLine(on())).toBe("On. The next learner added without a number gets KR-1043.");
    expect(statusLine(on({ next_admission_no: null }))).toMatch(/no number is left/);
    expect(statusLine(on({ enabled: false, next_admission_no: null }))).toBe("Off. Turned back on, numbers carry on after KR-1042.");
    expect(statusLine(never)).toBe("Off. The office types every learner's admission number.");
  });

  it("the roster line describes the learners' own numbers", () => {
    expect(rosterLine(on())).toBe("312 learners' numbers start with KR-; the highest is KR-1042.");
    expect(rosterLine(on({ roster_pattern: { prefix: "", digits: 3, highest_number: 120, highest_admission_no: "120", learners: 1 } }))).toBe("1 learner's number is a plain number; the highest is 120.");
    expect(rosterLine(on({ roster_pattern: { prefix: "", digits: 3, highest_number: 120, highest_admission_no: "120", learners: 40 } }))).toBe("40 learners' numbers are plain numbers; the highest is 120.");
    expect(rosterLine(on({ roster_pattern: { prefix: "GDS/", digits: 3, highest_number: 9, highest_admission_no: "GDS/009", learners: 1 } }))).toBe("1 learner's number starts with GDS/; the highest is GDS/009.");
    expect(rosterLine(on({ roster_pattern: null }))).toBe("");
  });

  it("the example preview gives the next number, refuses what cannot be used, and warns when the roster is already past it", () => {
    expect(examplePreview("KR-1042", on())).toEqual({ ok: true, line: "The next learner gets KR-1043.", warning: null });
    expect(examplePreview("KR-0999", on())).toEqual({
      ok: true,
      line: "The next learner gets KR-1000.",
      warning: "Your learners already go up to KR-1042. Numbers already taken are skipped, but you may want to carry on from KR-1042.",
    });
    // another prefix: the roster's numbers are not this series
    expect(examplePreview("GDS/0001", on()).warning).toBeNull();
    expect(examplePreview("KR-", on())).toEqual({ ok: false, line: "It must end in its number, for example KR-1042.", warning: null });
  });
});
