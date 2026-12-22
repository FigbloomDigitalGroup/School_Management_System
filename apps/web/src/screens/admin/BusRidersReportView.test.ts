import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import {
  ALL_ROUTES, NO_CLASS, NO_STOP, UNKNOWN_STOP, busRidersSpec, classNameMap, compareRoutes, ridersInStopOrder, ridersText, ridersWithoutStop, splitRoutes,
  tripCountText, type BusRouteRiders,
} from "./BusRidersReportView";

const stops = [
  { id: "s3", name: "Kasarani", sequence: 3 },
  { id: "s1", name: "School gate", sequence: 1 },
  { id: "s2", name: "Kahawa Sukari", sequence: 2 },
];
const rider = (over: Partial<BusRouteRiders["riders"][number]> & Pick<BusRouteRiders["riders"][number], "learnerId">): BusRouteRiders["riders"][number] => ({
  name: `Learner ${over.learnerId}`, admissionNo: over.learnerId, stopId: "s1", trip: "two_way", ...over,
});

const routeA: BusRouteRiders = {
  route: { id: "rA", name: "Route 2 - Thika Road" },
  stops,
  riders: [
    rider({ learnerId: "l1", name: "Zawadi Otieno", admissionNo: "10", stopId: "s3" }),
    rider({ learnerId: "l2", name: "Amani Wanjiru", admissionNo: "9", stopId: "s2", trip: "one_way" }),
    rider({ learnerId: "l3", name: "Brian Kamau", admissionNo: "11", stopId: null }),
    rider({ learnerId: "l4", name: "Cynthia Njeri", admissionNo: "12", stopId: "s2" }),
    rider({ learnerId: "l5", name: "Dennis Mutua", admissionNo: "13", stopId: "gone" }),
  ],
};
const routeB: BusRouteRiders = { route: { id: "rB", name: "Route 10 - Ngong Road" }, stops: [], riders: [] };
const routeC: BusRouteRiders = { route: { id: "rC", name: "Route 1 - Eastern" }, stops: [{ id: "c1", name: "Gate", sequence: 1 }], riders: [rider({ learnerId: "l6", name: "Eva Achieng", admissionNo: "20", stopId: "c1" })] };

const classOf = new Map([["l1", "Grade 4 East"], ["l2", "Grade 5"], ["l3", NO_CLASS], ["l4", "Grade 4 East"], ["l5", "Grade 3"], ["l6", "Grade 1"]]);

describe("ridersInStopOrder", () => {
  it("lists riders by stop in route order, then a rider with no stop, then one whose stop was removed", () => {
    const rows = ridersInStopOrder(routeA, classOf);
    expect(rows.map((r) => r.name)).toEqual(["Amani Wanjiru", "Cynthia Njeri", "Zawadi Otieno", "Brian Kamau", "Dennis Mutua"]);
    expect(rows.map((r) => r.stop)).toEqual(["2. Kahawa Sukari", "2. Kahawa Sukari", "3. Kasarani", NO_STOP, UNKNOWN_STOP]);
  });

  it("orders riders at one stop by name, then admission number as a number", () => {
    const item: BusRouteRiders = {
      route: { id: "r", name: "R" }, stops,
      riders: [
        rider({ learnerId: "a", name: "Amani Wanjiru", admissionNo: "10" }),
        rider({ learnerId: "b", name: " amani wanjiru", admissionNo: "9" }),
        rider({ learnerId: "c", name: "Abel Kiprop", admissionNo: "30" }),
      ],
    };
    expect(ridersInStopOrder(item, null).map((r) => r.admissionNo)).toEqual(["30", "9", "10"]);
  });

  it("words the trip, and gives the class, 'No class', or nothing when classes were not read", () => {
    const rows = ridersInStopOrder(routeA, classOf);
    expect(rows.find((r) => r.name === "Amani Wanjiru")).toMatchObject({ trip: "One way", className: "Grade 5", admissionNo: "9" });
    expect(rows.find((r) => r.name === "Brian Kamau")!.className).toBe(NO_CLASS);
    expect(ridersInStopOrder(routeA, null).every((r) => r.className === "")).toBe(true);
    // a learner the roster does not know is blank, not "No class": the roster may be partial
    expect(ridersInStopOrder(routeA, new Map())[0]!.className).toBe("");
  });

  it("does not change the list it is given", () => {
    const before = routeA.riders.map((r) => r.learnerId);
    ridersInStopOrder(routeA, classOf);
    expect(routeA.riders.map((r) => r.learnerId)).toEqual(before);
  });
});

describe("classNameMap", () => {
  const classes = [{ id: "c1", name: "Grade 4 East" }];
  it("maps learners to their class name, and a learner with no class, or a class the reader cannot see, to 'No class'", () => {
    const m = classNameMap(classes, [{ id: "l1", class_id: "c1" }, { id: "l2", class_id: null }, { id: "l3", class_id: "other" }])!;
    expect([m.get("l1"), m.get("l2"), m.get("l3")]).toEqual(["Grade 4 East", NO_CLASS, NO_CLASS]);
  });
  it("is null when classes or learners could not be read, so the report has no Class column", () => {
    expect(classNameMap(null, [])).toBeNull();
    expect(classNameMap(classes, null)).toBeNull();
  });
});

describe("busRidersSpec for every route", () => {
  const spec = busRidersSpec({ routes: [routeA, routeB, routeC], classOf, pick: ALL_ROUTES });

  it("makes one group per route that has riders, routes in reading order (Route 1, then Route 2), and leaves out a route with none", () => {
    expect(spec.groups.map((g) => g.heading)).toEqual(["Route 1 - Eastern", "Route 2 - Thika Road"]);
    expect(spec.subtitle).toBe("All routes · 6 riders");
    expect(reportIsEmpty(spec)).toBe(false);
  });

  it("closes each route with its rider count and the two-way / one-way split under the right columns", () => {
    expect(spec.columns.map((c) => c.header)).toEqual(["Stop", "Admission no", "Learner", "Class", "Trip"]);
    expect(spec.groups[0]!.totals).toEqual(["", "", "1 rider", "", "1 two way"]);
    expect(spec.groups[1]!.totals).toEqual(["", "", "5 riders", "", "4 two way · 1 one way"]);
  });

  it("gives the CSV a Route column first, then the same columns the sheet prints", () => {
    const lines = reportCsv(spec, "Route").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    expect(lines[0]).toBe("Route,Stop,Admission no,Learner,Class,Trip");
    expect(lines[1]).toBe("Route 1 - Eastern,1. Gate,20,Eva Achieng,Grade 1,Two way");
    expect(lines).toHaveLength(1 + 6);
  });

  it("is empty when nobody rides", () => {
    expect(reportIsEmpty(busRidersSpec({ routes: [routeB], classOf, pick: ALL_ROUTES }))).toBe(true);
    expect(busRidersSpec({ routes: [], classOf, pick: ALL_ROUTES }).subtitle).toBe("All routes · 0 riders");
  });
});

describe("busRidersSpec for one route", () => {
  it("lists that route only, named in the subtitle", () => {
    const spec = busRidersSpec({ routes: [routeA, routeC], classOf, pick: "rC" });
    expect(spec.subtitle).toBe("Route 1 - Eastern · 1 rider");
    expect(spec.groups).toHaveLength(1);
    expect(spec.groups[0]!.rows.map((r) => r.name)).toEqual(["Eva Achieng"]);
  });

  it("gives an empty group with no closing line for a route with no riders, so the page can say so", () => {
    const spec = busRidersSpec({ routes: [routeA, routeB], classOf, pick: "rB" });
    expect(reportIsEmpty(spec)).toBe(true);
    expect(spec.groups[0]!.totals).toBeUndefined();
    expect(spec.subtitle).toBe("Route 10 - Ngong Road · 0 riders");
  });

  it("gives an empty report for a route that is not there", () => {
    const spec = busRidersSpec({ routes: [routeA], classOf, pick: "nope" });
    expect(spec.groups).toEqual([]);
    expect(reportIsEmpty(spec)).toBe(true);
  });

  it("leaves the Class column out when classes were not read, and the totals still line up", () => {
    const spec = busRidersSpec({ routes: [routeC], classOf: null, pick: "rC" });
    expect(spec.columns.map((c) => c.header)).toEqual(["Stop", "Admission no", "Learner", "Trip"]);
    expect(spec.groups[0]!.totals).toEqual(["", "", "1 rider", "1 two way"]);
    expect(reportCsv(spec, "Route").replace(/^\uFEFF/, "").split(/\r?\n/)[0]).toBe("Route,Stop,Admission no,Learner,Trip");
  });

  it("shows only what identifies a rider and where they board: no address, no money", () => {
    const spec = busRidersSpec({ routes: [routeA], classOf, pick: "rA" });
    expect(spec.columns.map((c) => c.header.toLowerCase()).join(" ")).not.toMatch(/address|landmark|phone|fee|price|band|balance/);
  });
});

describe("small helpers", () => {
  it("counts riders and splits trips", () => {
    expect(ridersText(1)).toBe("1 rider");
    expect(ridersText(1234)).toBe("1,234 riders");
    expect(tripCountText([{ trip: "Two way" }, { trip: "One way" }, { trip: "One way" }])).toBe("1 two way · 2 one way");
    expect(tripCountText([{ trip: "One way" }])).toBe("1 one way");
    expect(tripCountText([])).toBe("");
  });

  it("puts route numbers in number order", () => {
    expect([{ id: "1", name: "Route 10" }, { id: "2", name: "Route 2" }].sort(compareRoutes).map((r) => r.name)).toEqual(["Route 2", "Route 10"]);
  });

  it("splits routes into those with riders and those without", () => {
    const { withRiders, withoutRiders } = splitRoutes([routeA, routeB, routeC]);
    expect(withRiders.map((r) => r.route.id)).toEqual(["rC", "rA"]);
    expect(withoutRiders.map((r) => r.route.id)).toEqual(["rB"]);
  });

  it("counts the riders with no stop, for every route or the one picked", () => {
    expect(ridersWithoutStop([routeA, routeC])).toBe(1);
    expect(ridersWithoutStop([routeA, routeC], "rC")).toBe(0);
    expect(ridersWithoutStop([routeA, routeC], "rA")).toBe(1);
  });
});
