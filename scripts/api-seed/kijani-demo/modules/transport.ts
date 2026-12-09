import type { Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Transport: three vehicles, three routes through Nakuru's estates with their ordered stops, and about forty DAY learners
 * riding them (boarders never ride). Nothing here reaches a family: vehicles, routes, stops and the learner-to-route link only
 * write rows (and one security-audit line each); trips, trip events, incidents and vehicle locations, which do notify
 * guardians, are deliberately NOT created.
 *
 * Idempotent by plate (vehicles), route name, (route, stop name) and learner (one route per learner; a learner who already
 * has one is never moved).
 *
 * Two things the API shapes:
 *  - A stop has no pickup time (the table has none), so the times live in each route's description.
 *  - A vehicle is tied to a route only through a DRIVER ASSIGNMENT, which needs the driver's login (an active `driver`
 *    membership). The three drivers on file have no login (`userId` is null) and giving them one means an invitation, which the
 *    seeder never sends, so the assignment step runs only for a driver who has a login and otherwise says so. The intended
 *    bus is named in each route's description meanwhile.
 */

interface Stop { name: string; lat: number; lng: number; /** Morning pickup, "h:mm" (am). */ at: string }
interface RouteDef {
  name: string;
  plate: string;
  makeModel: string;
  capacity: number;
  driver: string;
  /** Share of the riders this route takes. */
  weight: number;
  /** Where the route runs, one line. */
  about: string;
  /** Morning arrival at school. */
  arrives: string;
  /** In `sequence` order: 1 is the stop nearest the school; the morning bus picks up from the last one backwards. */
  stops: Stop[];
}

const ROUTES: RouteDef[] = [
  {
    name: "East route: Lanet, Free Area and Section 58",
    plate: "KZZ 101A", makeModel: "Isuzu NQR school bus", capacity: 33, driver: "Joseph Kamau", weight: 0.42,
    about: "Comes in from Lanet along the Nakuru-Eldoret road through Free Area and Section 58.",
    arrives: "7:35",
    stops: [
      { name: "Section 58 Primary Stage", lat: -0.2812, lng: 36.0905, at: "7:12" },
      { name: "Free Area Roundabout", lat: -0.2851, lng: 36.1040, at: "7:04" },
      { name: "Shabab Estate Gate", lat: -0.2875, lng: 36.1190, at: "6:56" },
      { name: "Lanet Total Petrol Station", lat: -0.2790, lng: 36.1360, at: "6:46" },
      { name: "Lanet Umoja Stage", lat: -0.2740, lng: 36.1500, at: "6:38" },
      { name: "Lanet Police Post", lat: -0.2726, lng: 36.1568, at: "6:30" },
    ],
  },
  {
    name: "West route: Milimani, Barnabas and Kiamunyi",
    plate: "KZZ 202B", makeModel: "Isuzu NQR school bus", capacity: 33, driver: "Mary Wanjiru", weight: 0.36,
    about: "Starts at Kiamunyi and comes down through Barnabas and Milimani.",
    arrives: "7:30",
    stops: [
      { name: "Milimani Hospital Road Junction", lat: -0.2895, lng: 36.0705, at: "7:15" },
      { name: "Milimani Estate Gate A", lat: -0.2925, lng: 36.0650, at: "7:08" },
      { name: "Barnabas Shopping Centre", lat: -0.2745, lng: 36.0640, at: "6:58" },
      { name: "Barnabas Stage", lat: -0.2704, lng: 36.0604, at: "6:52" },
      { name: "Kiamunyi Junction", lat: -0.2616, lng: 36.0368, at: "6:40" },
      { name: "Kiamunyi Sports Ground Stage", lat: -0.2583, lng: 36.0302, at: "6:32" },
      { name: "Kiamunyi Ridgeways Gate", lat: -0.2552, lng: 36.0241, at: "6:25" },
    ],
  },
  {
    name: "South route: Naka, Lakeview and London",
    plate: "KZZ 303C", makeModel: "Toyota HiAce school van", capacity: 14, driver: "Peter Otieno", weight: 0.22,
    about: "Runs through Naka, the town centre, Lakeview and London to Kaptembwo.",
    arrives: "7:40",
    stops: [
      { name: "Naka Estate Gate B", lat: -0.2990, lng: 36.0905, at: "7:22" },
      { name: "Kenyatta Avenue Stage", lat: -0.3031, lng: 36.0800, at: "7:14" },
      { name: "Lakeview Estate Gate", lat: -0.3180, lng: 36.0576, at: "7:02" },
      { name: "London Shopping Centre", lat: -0.3290, lng: 36.0600, at: "6:52" },
      { name: "Kaptembwo Stage", lat: -0.3120, lng: 36.0245, at: "6:38" },
    ],
  },
];

/** How many day learners ride in all (a whole family at a time, so the count lands just above). */
const TARGET_RIDERS = 40;

const surnameOf = (fullName: string): string => String(fullName).trim().split(/\s+/).slice(-1)[0]!.toLowerCase();

function description(r: RouteDef): string {
  const pickups = [...r.stops].reverse().map((s) => `${s.at} ${s.name}`).join("; ");
  return `${r.about} Bus ${r.plate} (${r.makeModel}, ${r.capacity} seats), driver ${r.driver}. Morning pickups (am): ${pickups}; at school by ${r.arrives}. Afternoon: leaves school at 4:30 pm and drops in the same stops in reverse.`;
}

const mod: DemoModule = {
  name: "transport",
  about: "buses, routes, stops, riders",
  async run(ctx) {
    const get = ctx.client.get as unknown as (p: string, o: object) => Promise<any>;
    /** Every page of a route-scoped list. */
    const listRoute = async (template: string, routeId: string, key: string): Promise<Row[]> => {
      const out: Row[] = [];
      let cursor: string | undefined;
      do {
        const r = await get(template, { path: { tenantId: ctx.tenantId, routeId }, tenantId: ctx.tenantId, query: { limit: 200, cursor } });
        out.push(...(r[key] ?? []));
        cursor = r.page?.next_cursor ?? undefined;
      } while (cursor);
      return out;
    };

    // ---------------------------------------------------------------- vehicles
    const vehicleId = new Map<string, string>(); // plate -> id
    await ctx.step("vehicles", async () => {
      const have = await ctx.list("/v1/tenants/{tenantId}/vehicles", "vehicles");
      for (const v of have) vehicleId.set(String(v.plate_number), v.id);
      let made = 0;
      for (const r of ROUTES) {
        if (vehicleId.has(r.plate)) continue;
        const res = await ctx.client.post("/v1/tenants/{tenantId}/vehicles", { ...ctx.t, body: { plate_number: r.plate, make_model: r.makeModel, capacity: r.capacity } });
        vehicleId.set(r.plate, res.vehicle.id);
        made++;
      }
      return `${made} added, ${vehicleId.size} in all`;
    });

    // ---------------------------------------------------------------- routes
    const routeId = new Map<string, string>(); // route name -> id
    await ctx.step("routes", async () => {
      const have = await ctx.list("/v1/tenants/{tenantId}/transport-routes", "routes");
      for (const r of have) routeId.set(String(r.name), r.id);
      let made = 0;
      for (const r of ROUTES) {
        if (routeId.has(r.name)) continue;
        const res = await ctx.client.post("/v1/tenants/{tenantId}/transport-routes", { ...ctx.t, body: { name: r.name, description: description(r) } });
        routeId.set(r.name, res.route.id);
        made++;
      }
      return `${made} added, ${routeId.size} in all`;
    });

    // ---------------------------------------------------------------- stops
    const stopId = new Map<string, string>(); // `${route name}|${stop name}` -> id
    await ctx.step("stops", async () => {
      let made = 0;
      for (const r of ROUTES) {
        const rid = routeId.get(r.name);
        if (!rid) throw new Error(`route "${r.name}" is missing`);
        const have = await listRoute("/v1/tenants/{tenantId}/transport-routes/{routeId}/stops", rid, "stops");
        const byName = new Map(have.map((s) => [String(s.name), s.id as string]));
        for (const [i, s] of r.stops.entries()) {
          let id = byName.get(s.name);
          if (!id) {
            const res = await ctx.client.post("/v1/tenants/{tenantId}/transport-routes/{routeId}/stops", {
              path: { tenantId: ctx.tenantId, routeId: rid }, tenantId: ctx.tenantId,
              body: { name: s.name, sequence: i + 1, lat: s.lat, lng: s.lng },
            });
            id = res.stop.id;
            made++;
          }
          stopId.set(`${r.name}|${s.name}`, id!);
        }
      }
      return `${made} added, ${stopId.size} stops in all`;
    });

    // ---------------------------------------------------------------- drivers on vehicles (only drivers who have a login)
    await ctx.step("driver assignments", async () => {
      const current = await ctx.list("/v1/tenants/{tenantId}/vehicle-assignments", "assignments");
      let made = 0, kept = 0;
      const noLogin: string[] = [];
      for (const r of ROUTES) {
        const vid = vehicleId.get(r.plate), rid = routeId.get(r.name);
        const driver = ctx.staff.find((s) => s.full_name === r.driver && s.classification === "driver");
        if (!vid || !rid) continue;
        if (!driver?.userId) { noLogin.push(r.driver); continue; }
        if (current.some((a) => a.vehicle_id === vid && a.driver_user_id === driver.userId && a.route_id === rid)) { kept++; continue; }
        await ctx.client.post("/v1/tenants/{tenantId}/vehicles/{vehicleId}/assignments", {
          path: { tenantId: ctx.tenantId, vehicleId: vid }, tenantId: ctx.tenantId,
          body: { driver_user_id: driver.userId as string, route_id: rid },
        });
        made++;
      }
      return `${made} added, ${kept} already there${noLogin.length ? `; skipped (no login, so the API cannot assign them): ${noLogin.join(", ")}` : ""}`;
    });

    // ---------------------------------------------------------------- riders
    await ctx.step("riders", async () => {
      const taken = new Set<string>(); // learners already on a route: never moved
      const count = new Map<string, number>(); // route name -> riders so far
      for (const r of ROUTES) {
        const rid = routeId.get(r.name);
        if (!rid) throw new Error(`route "${r.name}" is missing`);
        const riders = await listRoute("/v1/tenants/{tenantId}/transport-routes/{routeId}/riders", rid, "riders");
        for (const x of riders) taken.add(String(x.learner_id));
        count.set(r.name, riders.length);
      }
      // Day learners only, a family (same surname) at a time so brothers and sisters ride together; the families are
      // ranked by a stable hash and taken until about TARGET_RIDERS are in.
      const day = ctx.learners.filter((l) => !l.boarding && ctx.classOf.has(l.id));
      const families = new Map<string, Row[]>();
      for (const l of day) { const k = surnameOf(l.full_name); families.set(k, [...(families.get(k) ?? []), l]); }
      const ranked = [...families.entries()].sort((a, b) => ctx.rnd("transport-family", a[0]) - ctx.rnd("transport-family", b[0]) || a[0].localeCompare(b[0]));
      const chosen: Array<[string, Row[]]> = [];
      let n = 0;
      for (const f of ranked) { if (n >= TARGET_RIDERS) break; chosen.push(f); n += f[1].length; }

      const total = ROUTES.reduce((s, r) => s + r.weight, 0);
      const pickRoute = (surname: string): RouteDef => {
        let x = ctx.rnd("transport-route", surname) * total;
        for (const r of ROUTES) { x -= r.weight; if (x < 0) return r; }
        return ROUTES[0]!;
      };
      let made = 0, skipped = 0;
      for (const [surname, kids] of chosen) {
        let r = pickRoute(surname);
        // Respect the vehicle's seats: if the family does not fit, the next route that has room takes it.
        for (const alt of [r, ...ROUTES.filter((x) => x !== r)]) {
          const fresh = kids.filter((k) => !taken.has(k.id)).length;
          if ((count.get(alt.name) ?? 0) + fresh <= alt.capacity) { r = alt; break; }
        }
        const stop = ctx.pick(r.stops, "transport-stop", surname, r.name);
        const rid = routeId.get(r.name)!, sid = stopId.get(`${r.name}|${stop.name}`)!;
        for (const kid of kids) {
          if (taken.has(kid.id)) { skipped++; continue; }
          if ((count.get(r.name) ?? 0) + 1 > r.capacity) { skipped++; continue; }
          await ctx.client.put("/v1/tenants/{tenantId}/learner-transport", { ...ctx.t, body: { learner_id: kid.id, route_id: rid, stop_id: sid } });
          taken.add(kid.id);
          count.set(r.name, (count.get(r.name) ?? 0) + 1);
          made++;
        }
      }
      const split = ROUTES.map((r) => `${r.plate} ${count.get(r.name) ?? 0}/${r.capacity}`).join(", ");
      return `${made} riders added (${skipped} already on a route or no seat); on the buses now: ${split}; of ${day.length} day learners (the ${ctx.learners.length - day.length} boarders never ride)`;
    });
  },
};
export default mod;
