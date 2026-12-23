import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { archiveRouteConfirm, routeEdits } from "./RouteEditArchiveView";

describe("archiving a bus route", () => {
  it("says Archive, not Delete, what is kept, what refuses it, that the name stays taken, and that it cannot be undone", () => {
    const c = archiveRouteConfirm("Route B - Thika Road");
    expect(c.title).toBe("Archive Route B - Thika Road?");
    expect(c.confirmLabel).toBe("Archive");
    expect(c.danger).toBe(true);
    expect(c.body).toMatch(/Nothing is deleted/);
    expect(c.body).toMatch(/past trips and invoices are kept/);
    expect(c.body).toMatch(/keeps its driver and has no route: give it another route before its driver's next trip/);
    expect(c.body).toMatch(/learners still ride/);
    expect(c.body).toMatch(/on a trip right now/);
    expect(c.body).toMatch(/name stays taken/);
    expect(c.body).toMatch(/cannot be undone/);
    expect(`${c.title} ${c.body} ${c.confirmLabel}`).not.toMatch(/delete(?!d)/i);
  });
});

describe("what editing a route sends", () => {
  const route = { name: "Route A", description: "Via Kasarani" };

  it("sends only what changed, trimmed", () => {
    expect(routeEdits(route, "  Route A2 ", "Via Kasarani")).toEqual({ name: "Route A2" });
    expect(routeEdits(route, "Route A", " Via Kasarani and Mwiki ")).toEqual({ description: "Via Kasarani and Mwiki" });
    expect(routeEdits(route, "Route A2", "")).toEqual({ name: "Route A2", description: "" });
  });

  it("sends nothing when nothing changed or the name is blank, so Save stays off", () => {
    expect(routeEdits(route, "Route A", "Via Kasarani")).toBeNull();
    expect(routeEdits(route, " Route A ", " Via Kasarani ")).toBeNull();
    expect(routeEdits(route, "   ", "Something new")).toBeNull();
    expect(routeEdits({ name: "Route C", description: null }, "Route C", "")).toBeNull();
    expect(routeEdits({ name: "Route C", description: null }, "Route C", "New")).toEqual({ description: "New" });
  });
});

describe("the Fleet page wires both controls to the API", () => {
  const fleet = readFileSync(new URL("./Fleet.tsx", import.meta.url), "utf8");

  it("asks before archiving, then calls archiveRoute and shows the API's reason when refused", () => {
    expect(fleet).toMatch(/confirmDialog\(archiveRouteConfirm\(route\.name\)\)/);
    expect(fleet).toMatch(/await archiveRoute\(\{ tenantId: tenant\.id, routeId: route\.id \}\)/);
    expect(fleet).toMatch(/"Could not archive the route: " \+/);
  });

  it("edits through updateRoute with only the changed fields", () => {
    expect(fleet).toMatch(/routeEdits\(route, name, description\)/);
    expect(fleet).toMatch(/await updateRoute\(\{ tenantId, routeId: route\.id, \.\.\.edits \}\)/);
  });
});
