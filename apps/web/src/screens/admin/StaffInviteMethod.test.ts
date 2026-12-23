import { describe, expect, it } from "vitest";
import { defaultStaffInviteMethod, staffInviteMethods, textedInviteNote } from "./StaffInviteMethod";

describe("how a member of staff is invited to sign in", () => {
  it("offers a text message to a driver only, first", () => {
    expect(staffInviteMethods("driver")).toEqual(["sms", "email"]);
    for (const role of ["teacher", "staff", "school_admin"]) expect(staffInviteMethods(role)).toEqual(["email"]);
  });

  it("opens a driver's card on a text message unless the record has an e-mail address and no phone", () => {
    expect(defaultStaffInviteMethod({ role: "driver", email: null, phone: "0712 345 678" })).toBe("sms");
    expect(defaultStaffInviteMethod({ role: "driver", email: "d@example.com", phone: "0712345678" })).toBe("sms");
    expect(defaultStaffInviteMethod({ role: "driver", email: null, phone: null })).toBe("sms");
    expect(defaultStaffInviteMethod({ role: "driver", email: "d@example.com", phone: "  " })).toBe("email");
  });

  it("everyone else is invited by e-mail, whatever their record has", () => {
    expect(defaultStaffInviteMethod({ role: "teacher", email: null, phone: "0712345678" })).toBe("email");
    expect(defaultStaffInviteMethod({ role: "staff", email: null, phone: null })).toBe("email");
  });

  it("says where the text went, when it ends, and that sending again replaces it", () => {
    expect(textedInviteNote("***678", "26 Dec 2026")).toBe("Invitation texted to ***678. It ends on 26 Dec 2026. Sending it again replaces this one.");
    expect(textedInviteNote(null, "26 Dec 2026")).toBe("Invitation texted to their phone. It ends on 26 Dec 2026. Sending it again replaces this one.");
  });
});
