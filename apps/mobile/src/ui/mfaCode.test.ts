import { describe, expect, it } from "vitest";
import { cleanRecoveryCode, digitsOnly, groupSecret, isCompleteCode, isRecoveryCodeReady, MFA_CODE_LENGTH, RECOVERY_CODE_MAX, spellOut } from "./mfaCode";

describe("digitsOnly", () => {
  it("keeps the digits typed, in order", () => {
    expect(digitsOnly("123456")).toBe("123456");
    expect(digitsOnly("")).toBe("");
  });

  it("drops everything that is not a digit, so a paste of '123 456' or '123-456' still works", () => {
    expect(digitsOnly("123 456")).toBe("123456");
    expect(digitsOnly("123-456")).toBe("123456");
    expect(digitsOnly("code: 123456\n")).toBe("123456");
    expect(digitsOnly("abc")).toBe("");
  });

  it("stops at the code length the server takes", () => {
    expect(MFA_CODE_LENGTH).toBe(6);
    expect(digitsOnly("1234567890")).toBe("123456");
  });

  it("does not take digits of other scripts", () => {
    expect(digitsOnly("١٢٣٤٥٦")).toBe("");
  });
});

describe("isCompleteCode", () => {
  it("is true only at exactly six digits", () => {
    expect(isCompleteCode("12345")).toBe(false);
    expect(isCompleteCode("123456")).toBe(true);
    expect(isCompleteCode("1234567")).toBe(false);
  });
});

describe("cleanRecoveryCode", () => {
  it("removes spaces and line breaks (a paste often brings one) and leaves the code's letters and dash alone", () => {
    expect(cleanRecoveryCode(" a1b2c3-d4e5f6\n")).toBe("a1b2c3-d4e5f6");
    expect(cleanRecoveryCode("a1b2c3 - d4e5f6")).toBe("a1b2c3-d4e5f6");
    expect(cleanRecoveryCode("A1B2C3-d4e5f6")).toBe("A1B2C3-d4e5f6");
  });

  it("is no longer than the server takes", () => {
    expect(cleanRecoveryCode("x".repeat(100))).toHaveLength(RECOVERY_CODE_MAX);
  });
});

describe("isRecoveryCodeReady", () => {
  it("needs the six characters the server asks for at least", () => {
    expect(isRecoveryCodeReady("a1b2c")).toBe(false);
    expect(isRecoveryCodeReady("a1b2c3")).toBe(true);
    expect(isRecoveryCodeReady("a1b2c3-d4e5f6")).toBe(true);
  });
});

describe("groupSecret", () => {
  it("lays the key out in fours", () => {
    expect(groupSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
  });

  it("keeps a last short group and takes spaces out first", () => {
    expect(groupSecret("ABCDEFGHIJ")).toBe("ABCD EFGH IJ");
    expect(groupSecret("ABCD EFGH")).toBe("ABCD EFGH");
  });
});

describe("spellOut", () => {
  it("says each character on its own, with a pause between groups of four", () => {
    expect(spellOut("JBSWY3DP")).toBe("J B S W, Y 3 D P");
  });

  it("calls a dash a dash", () => {
    expect(spellOut("a1b2c3-d4e5f6")).toBe("a 1 b 2, c 3 dash d, 4 e 5 f, 6");
  });
});
