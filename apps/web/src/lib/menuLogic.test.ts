import { describe, expect, it } from "vitest";
import { menuPlacement, nextMenuIndex, typeAheadIndex } from "./menuLogic";

describe("nextMenuIndex", () => {
  it("moves down and up, going round at either end", () => {
    expect(nextMenuIndex(3, 0, "ArrowDown")).toBe(1);
    expect(nextMenuIndex(3, 2, "ArrowDown")).toBe(0);
    expect(nextMenuIndex(3, 0, "ArrowUp")).toBe(2);
    expect(nextMenuIndex(3, 2, "ArrowUp")).toBe(1);
  });

  it("starts at the first item going down and the last going up when nothing is focused", () => {
    expect(nextMenuIndex(4, -1, "ArrowDown")).toBe(0);
    expect(nextMenuIndex(4, -1, "ArrowUp")).toBe(3);
  });

  it("jumps to the ends with Home and End", () => {
    expect(nextMenuIndex(5, 2, "Home")).toBe(0);
    expect(nextMenuIndex(5, 2, "End")).toBe(4);
  });

  it("has nowhere to go in an empty menu", () => {
    expect(nextMenuIndex(0, -1, "ArrowDown")).toBe(-1);
    expect(nextMenuIndex(0, -1, "End")).toBe(-1);
  });
});

describe("typeAheadIndex", () => {
  const labels = ["Open invoice", "Print invoice", "Pay", "Sell uniform"];

  it("finds the next label starting with the letter, case ignored", () => {
    expect(typeAheadIndex(labels, 0, "p")).toBe(1);
    expect(typeAheadIndex(labels, 1, "P")).toBe(2);
  });

  it("goes round to the top", () => {
    expect(typeAheadIndex(labels, 2, "p")).toBe(1);
    expect(typeAheadIndex(labels, 3, "o")).toBe(0);
  });

  it("stays put when only the focused item matches, and finds nothing when no label does", () => {
    expect(typeAheadIndex(labels, 3, "s")).toBe(3);
    expect(typeAheadIndex(labels, 0, "z")).toBe(-1);
  });

  it("ignores anything but one letter", () => {
    expect(typeAheadIndex(labels, 0, "pr")).toBe(-1);
    expect(typeAheadIndex(labels, 0, "")).toBe(-1);
    expect(typeAheadIndex([], -1, "p")).toBe(-1);
  });

  it("starts from the top when nothing is focused", () => {
    expect(typeAheadIndex(labels, -1, "o")).toBe(0);
  });
});

describe("menuPlacement", () => {
  const view = { width: 1280, height: 800 };
  const button = { top: 100, bottom: 136, left: 900, right: 1000 };

  it("opens under the button, lined up with its right edge or its left edge", () => {
    expect(menuPlacement(button, { width: 280, height: 200 }, view, "end")).toEqual({ top: 140, left: 720, maxHeight: null });
    expect(menuPlacement(button, { width: 280, height: 200 }, view, "start")).toEqual({ top: 140, left: 900, maxHeight: null });
  });

  it("is moved in so it never runs off either side of the window", () => {
    expect(menuPlacement({ ...button, left: 1200, right: 1270 }, { width: 280, height: 200 }, view, "start").left).toBe(1280 - 280 - 8);
    expect(menuPlacement({ ...button, left: 10, right: 60 }, { width: 280, height: 200 }, view, "end").left).toBe(8);
  });

  it("opens above the button when there is no room below", () => {
    const low = { top: 700, bottom: 736, left: 900, right: 1000 };
    expect(menuPlacement(low, { width: 280, height: 300 }, view, "end")).toEqual({ top: 396, left: 720, maxHeight: null });
  });

  it("scrolls on the roomier side when there is room on neither", () => {
    const mid = { top: 380, bottom: 416, left: 900, right: 1000 };
    expect(menuPlacement(mid, { width: 280, height: 700 }, view, "end")).toEqual({ top: 420, left: 720, maxHeight: 372 });
    const lowish = { top: 500, bottom: 536, left: 900, right: 1000 };
    expect(menuPlacement(lowish, { width: 280, height: 700 }, view, "end")).toEqual({ top: 8, left: 720, maxHeight: 488 });
  });
});
