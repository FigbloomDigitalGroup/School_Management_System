import { describe, expect, it } from "vitest";
import { twoStepView } from "./twoStepView";

describe("twoStepView", () => {
  describe("where the server makes two-step optional", () => {
    it("offers Set up, and nothing else, to someone who has not turned it on", () => {
      const v = twoStepView({ required: false, enrolled: false, enforcement: "optional" });
      expect(v.badge).toBe("Off");
      expect(v.canSetUp).toBe(true);
      expect(v.canTurnOff).toBe(false);
      expect(v.canMakeNewCodes).toBe(false);
    });

    it("offers Turn off and new recovery codes to someone who has it on", () => {
      const v = twoStepView({ required: false, enrolled: true, enforcement: "optional" });
      expect(v.badge).toBe("On");
      expect(v.canSetUp).toBe(false);
      expect(v.canTurnOff).toBe(true);
      expect(v.canMakeNewCodes).toBe(true);
    });

    it("never tells the person their role forces it", () => {
      for (const enrolled of [true, false]) {
        const v = twoStepView({ required: true, enrolled, enforcement: "optional" });
        expect(v.text).not.toMatch(/role needs it/i);
        expect(v.canTurnOff).toBe(enrolled);
        expect(v.canSetUp).toBe(!enrolled);
      }
    });
  });

  describe("where the server enforces it by role (unchanged)", () => {
    it("never offers Set up: it is done at sign-in", () => {
      expect(twoStepView({ required: true, enrolled: false, enforcement: "enforce" }).canSetUp).toBe(false);
      expect(twoStepView({ required: false, enrolled: false, enforcement: "enforce" }).canSetUp).toBe(false);
    });

    it("says a person whose role needs it will be asked at their next sign-in", () => {
      const v = twoStepView({ required: true, enrolled: false, enforcement: "enforce" });
      expect(v.badge).toBe("Not set up");
      expect(v.text).toMatch(/next time you sign in/);
    });

    it("lets a person whose role needs it keep it on, but offers them new codes", () => {
      const v = twoStepView({ required: true, enrolled: true, enforcement: "enforce" });
      expect(v.badge).toBe("On");
      expect(v.canTurnOff).toBe(false);
      expect(v.canMakeNewCodes).toBe(true);
    });

    it("lets a person whose role does not need it turn it off", () => {
      const v = twoStepView({ required: false, enrolled: true, enforcement: "enforce" });
      expect(v.canTurnOff).toBe(true);
      expect(v.canMakeNewCodes).toBe(true);
    });
  });
});
