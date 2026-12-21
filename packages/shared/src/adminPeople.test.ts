import { afterEach, describe, expect, it, vi } from "vitest";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./api/client";
import { createMemoryTokenStore } from "./api/tokenStore";
import { callUrl, guardianCalls, learnerLine, MIN_SEARCH_LENGTH, RELATIONSHIP_WORD, searchLearners, searchStaff, searchText, staffLine } from "./adminPeople";
import { initBackend, resetBackend } from "./backend";
import { BASE, createFakeApi } from "./testing/fakeApi";

const T = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("what was typed", () => {
  it("loses the characters that would cut the filter short, and the spaces around it", () => {
    expect(searchText("  Ann,(Wan)%jiru ")).toBe("Ann  Wan  jiru");
    expect(searchText("Ann")).toBe("Ann");
  });
});

describe("finding a learner", () => {
  it("asks nothing until there are two letters", async () => {
    const api = createFakeApi({});
    vi.stubGlobal("fetch", api.fetch);
    initBackend({ kind: "api", apiUrl: BASE });
    resetApiClient();
    setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
    setApiActiveTenant(T);
    expect(await searchLearners("school-1", "A")).toEqual([]);
    expect(await searchLearners("school-1", "  ,  ")).toEqual([]);
    expect(MIN_SEARCH_LENGTH).toBe(2);
    expect(api.calls).toHaveLength(0);
  });
});

describe("finding a member of staff", () => {
  it("asks nothing for one letter", async () => {
    const api = createFakeApi({});
    vi.stubGlobal("fetch", api.fetch);
    initBackend({ kind: "api", apiUrl: BASE });
    resetApiClient();
    setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
    setApiActiveTenant(T);
    expect(await searchStaff("school-1", "G")).toEqual([]);
    expect(api.calls).toHaveLength(0);
  });
});

describe("the lines under a name", () => {
  it("says admission number, class and whether they board", () => {
    expect(learnerLine({ admissionNo: "1042", className: "Form 1A", boarding: true })).toBe("ADM 1042 · Form 1A · Boarder");
    expect(learnerLine({ admissionNo: "1042", className: "Form 1A", boarding: false })).toBe("ADM 1042 · Form 1A · Day scholar");
    expect(learnerLine({ admissionNo: "2042", className: null, boarding: false })).toBe("ADM 2042 · Day scholar");
  });

  it("gives a member of staff's own title, else what they are", () => {
    expect(staffLine({ role: "school_admin", title: "Principal" })).toBe("Principal");
    expect(staffLine({ role: "teacher", title: null })).toBe("Teacher");
    expect(staffLine({ role: "staff", title: "   " })).toBe("Staff");
    expect(staffLine({ role: "driver", title: null })).toBe("Driver");
    expect(staffLine({ role: "school_admin", title: null })).toBe("Admin");
  });

  it("names a guardian's relationship", () => {
    expect(RELATIONSHIP_WORD).toEqual({ mother: "Mother", father: "Father", guardian: "Guardian" });
  });
});

describe("calling a number", () => {
  it("is the dialer's link in international form, from a local number, a spaced one or one already international", () => {
    expect(callUrl("0712 345 678", "KE")).toBe("tel:+254712345678");
    expect(callUrl("+254 712 345 678", "KE")).toBe("tel:+254712345678");
    expect(callUrl("254712345678", "KE")).toBe("tel:+254712345678");
    expect(callUrl("0772 123 456", "UG")).toBe("tel:+256772123456");
  });

  it("is nothing when there is no number, or too little of one to dial", () => {
    expect(callUrl(null, "KE")).toBeNull();
    expect(callUrl(undefined, "KE")).toBeNull();
    expect(callUrl("", "KE")).toBeNull();
    expect(callUrl("  n/a ", "KE")).toBeNull();
    expect(callUrl("0712", "KE")).toBeNull();
  });
});

describe("the numbers a guardian can be called on", () => {
  it("lists the main number and then the other, as the school has them written", () => {
    expect(guardianCalls({ phone: "0712 345 678", alt_phone: "0733 111 222" }, "KE")).toEqual([
      { which: "phone", number: "0712 345 678", url: "tel:+254712345678" },
      { which: "alt", number: "0733 111 222", url: "tel:+254733111222" },
    ]);
  });

  it("lists one number once, even when it is written two ways", () => {
    expect(guardianCalls({ phone: "0712 345 678", alt_phone: "+254712345678" }, "KE")).toHaveLength(1);
  });

  it("lists the other number when it is the only one, and nothing when there is none", () => {
    expect(guardianCalls({ phone: null, alt_phone: "0733 111 222" }, "KE")).toEqual([{ which: "alt", number: "0733 111 222", url: "tel:+254733111222" }]);
    expect(guardianCalls({ phone: "", alt_phone: null }, "KE")).toEqual([]);
  });
});
