import { describe, expect, it } from "vitest";
import type { Role } from "@figbloom/shared";
import { PORTALS, portalById, portalOfRole, wrongPortalMessage } from "./portals";

const ALL_ROLES: Role[] = ["super_admin", "school_admin", "org_admin", "teacher", "student", "parent", "driver", "staff"];

describe("the sign-in portals", () => {
  it("are the six the sign-in page offers, in order", () => {
    expect(PORTALS.map((p) => p.id)).toEqual(["admin", "teacher", "student", "parent", "driver", "staff"]);
  });

  it("send every role to exactly one portal, so a signed-in account always has one to be pointed to", () => {
    for (const role of ALL_ROLES) {
      expect(PORTALS.filter((p) => p.roles.includes(role)).map((p) => p.id), role).toHaveLength(1);
      expect(portalOfRole(role)).toBeDefined();
    }
  });

  it("put the administrators, the organization's and the platform's together under Admin", () => {
    expect(portalOfRole("school_admin")?.id).toBe("admin");
    expect(portalOfRole("org_admin")?.id).toBe("admin");
    expect(portalOfRole("super_admin")?.id).toBe("admin");
  });

  it("each carry what the picker and the form need", () => {
    for (const p of PORTALS) {
      expect(p.label, p.id).not.toBe("");
      expect(p.blurb, p.id).not.toBe("");
      expect(p.idHint, p.id).toMatch(/^e\.g\. [A-Z]{2}-0001$/);
      expect(p.art, p.id).toMatch(/^\/portals\/.+\.webp$/);
    }
  });

  it("are found by id, and none is found for no choice", () => {
    expect(portalById("teacher")?.label).toBe("Teacher");
    expect(portalById(null)).toBeNull();
  });
});

describe("wrongPortalMessage", () => {
  const portal = (id: Parameters<typeof portalById>[0]) => portalById(id)!;

  it("is null when the account belongs to the portal it came in through", () => {
    expect(wrongPortalMessage(portal("teacher"), "teacher")).toBeNull();
    expect(wrongPortalMessage(portal("admin"), "school_admin")).toBeNull();
    expect(wrongPortalMessage(portal("admin"), "org_admin")).toBeNull();
    expect(wrongPortalMessage(portal("admin"), "super_admin")).toBeNull();
  });

  it("says which portal is the account's own", () => {
    expect(wrongPortalMessage(portal("student"), "teacher")).toBe("That's not a student account. Use the Teacher portal instead.");
    expect(wrongPortalMessage(portal("teacher"), "parent")).toBe("That's not a teacher account. Use the Parent portal instead.");
    expect(wrongPortalMessage(portal("teacher"), "staff")).toBe("That's not a teacher account. Use the Other staff portal instead.");
  });

  it("says 'an' before a vowel", () => {
    expect(wrongPortalMessage(portal("admin"), "teacher")).toBe("That's not an admin account. Use the Teacher portal instead.");
  });
});
