import { describe, expect, it } from "vitest";
import { filterOptions, fold } from "./selectFilter";

const OPTIONS = [
  { value: "1", label: "José Álvarez", hint: "Class 4B" },
  { value: "2", label: "Zoë Mwangi", hint: "Class 5A" },
  { value: "3", label: "Amina Otieno" },
  { value: "4", label: "ZOE Karanja", hint: "Class 4B" },
];

describe("fold", () => {
  it("lower-cases, takes accents off and trims", () => {
    expect(fold("  José ÁLVAREZ ")).toBe("jose alvarez");
    expect(fold("Zoë")).toBe("zoe");
  });

  it("copes with an empty string", () => {
    expect(fold("")).toBe("");
  });
});

describe("filterOptions", () => {
  it("returns every option, in order, when nothing (or only spaces) is typed", () => {
    expect(filterOptions(OPTIONS, "").map((o) => o.value)).toEqual(["1", "2", "3", "4"]);
    expect(filterOptions(OPTIONS, "   ").map((o) => o.value)).toEqual(["1", "2", "3", "4"]);
  });

  it("ignores case", () => {
    expect(filterOptions(OPTIONS, "AMINA").map((o) => o.value)).toEqual(["3"]);
  });

  it("ignores accents on either side", () => {
    expect(filterOptions(OPTIONS, "jose").map((o) => o.value)).toEqual(["1"]);
    expect(filterOptions(OPTIONS, "ZOË").map((o) => o.value)).toEqual(["2", "4"]);
    expect(filterOptions(OPTIONS, "alvarez").map((o) => o.value)).toEqual(["1"]);
  });

  it("matches a part of a word, not only its start", () => {
    expect(filterOptions(OPTIONS, "wang").map((o) => o.value)).toEqual(["2"]);
  });

  it("searches the hint as well as the label", () => {
    expect(filterOptions(OPTIONS, "5a").map((o) => o.value)).toEqual(["2"]);
  });

  it("needs every word, in any order", () => {
    expect(filterOptions(OPTIONS, "4b zoe").map((o) => o.value)).toEqual(["4"]);
    expect(filterOptions(OPTIONS, "zoe 4b").map((o) => o.value)).toEqual(["4"]);
    expect(filterOptions(OPTIONS, "zoe 9z")).toEqual([]);
  });

  it("returns nothing when nothing matches, and does not change the list it was given", () => {
    const copy = OPTIONS.map((o) => ({ ...o }));
    expect(filterOptions(OPTIONS, "xyz")).toEqual([]);
    expect(OPTIONS).toEqual(copy);
  });
});
