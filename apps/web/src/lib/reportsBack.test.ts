import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AdminArea } from "@figbloom/shared";
import { allReportsPath, useReportsBack } from "../components/report/reportsBack";
import { SessionCtx } from "./sessionContext";
import type { Session } from "./useSession";

/** What useReportsBack gives for a signed-in person, rendered as text. */
function backFor(role: string, adminAreas: AdminArea[] = [], extra: Partial<Session> = {}): string {
  const session = {
    loading: false,
    profile: { id: "p1", role, full_name: "Someone" },
    tenant: { id: "t1", slug: "kijani", name: "Kijani Ridge" },
    impersonating: null, actingForTenant: false, actingOrganization: null, delegatedOrgConsole: false, delegatedPermissions: [],
    adminAreas, schoolSuspended: false,
    ...extra,
  } as unknown as Session;
  function Probe() {
    const back = useReportsBack();
    return createElement("p", null, back ? `${back.label} ${back.to}` : "none");
  }
  return renderToStaticMarkup(createElement(SessionCtx.Provider, { value: session }, createElement(Probe)));
}

describe("the All reports link on a report page", () => {
  it("goes to the School reports page with its list open", () => {
    expect(allReportsPath("kijani")).toBe("/s/kijani/admin/reports?view=all");
    expect(backFor("school_admin")).toContain("All reports /s/kijani/admin/reports?view=all");
  });

  it("is there for someone acting for the school from its organization", () => {
    expect(backFor("org_admin", [], { actingForTenant: true })).toContain("All reports");
  });

  it("is left out for someone who holds only an area (a bursar with Fees), since School reports needs full access", () => {
    expect(backFor("staff", ["fees"])).toContain("none");
    expect(backFor("teacher", ["people", "fees"])).toContain("none");
  });
});
