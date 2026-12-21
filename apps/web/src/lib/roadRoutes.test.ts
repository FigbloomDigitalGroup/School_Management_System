import { describe, expect, it, vi } from "vitest";
import { driveTime, MAX_ROAD_ROUTE_STOPS, roadPath, type RoadPoint, type RoutesLibrary } from "./roadRoutes";

type Request = Parameters<RoutesLibrary["Route"]["computeRoutes"]>[0];
type Answer = Awaited<ReturnType<RoutesLibrary["Route"]["computeRoutes"]>>;

/** A stand-in for Google's routes library: records the request, answers what it is told to. */
function fakeLib(answer: Answer | Error) {
  const computeRoutes = vi.fn(async (_req: Request) => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { lib: { Route: { computeRoutes } } as RoutesLibrary, computeRoutes };
}

const stop = (n: number): RoadPoint => ({ lat: -1.28 - n / 100, lng: 36.8 - n / 100 });
const stops = (n: number) => Array.from({ length: n }, (_, i) => stop(i));

describe("roadPath", () => {
  it("asks for the first stop as the origin, the last as the destination and the ones between, in order", async () => {
    const { lib, computeRoutes } = fakeLib({ routes: [{ path: [{ lat: 1, lng: 2 }] }] });
    await roadPath(lib, stops(4));
    expect(computeRoutes).toHaveBeenCalledTimes(1);
    const req = computeRoutes.mock.calls[0]![0];
    expect(req.origin).toEqual(stop(0));
    expect(req.destination).toEqual(stop(3));
    expect(req.intermediates).toEqual([{ location: stop(1) }, { location: stop(2) }]);
    expect(req.travelMode).toBe("DRIVING");
    expect(req.fields).toEqual(["path"]);
  });

  it("works for a route of two stops (no stops between)", async () => {
    const { lib, computeRoutes } = fakeLib({ routes: [{ path: [{ lat: 1, lng: 2 }] }] });
    await roadPath(lib, stops(2));
    expect(computeRoutes.mock.calls[0]![0].intermediates).toEqual([]);
  });

  it("returns the road path as plain lat/lng numbers", async () => {
    const { lib } = fakeLib({ routes: [{ path: [{ lat: -1.1, lng: 36.1 }, { lat: -1.2, lng: 36.2 }] }] });
    expect(await roadPath(lib, stops(3))).toEqual([{ lat: -1.1, lng: 36.1 }, { lat: -1.2, lng: 36.2 }]);
  });

  it("does not ask Google for fewer than two stops", async () => {
    const { lib, computeRoutes } = fakeLib({ routes: [{ path: [{ lat: 1, lng: 2 }] }] });
    expect(await roadPath(lib, [])).toBeNull();
    expect(await roadPath(lib, stops(1))).toBeNull();
    expect(computeRoutes).not.toHaveBeenCalled();
  });

  it("does not ask Google for more stops than it allows, but does at the limit", async () => {
    const { lib, computeRoutes } = fakeLib({ routes: [{ path: [{ lat: 1, lng: 2 }] }] });
    expect(await roadPath(lib, stops(MAX_ROAD_ROUTE_STOPS + 1))).toBeNull();
    expect(computeRoutes).not.toHaveBeenCalled();
    expect(await roadPath(lib, stops(MAX_ROAD_ROUTE_STOPS))).not.toBeNull();
    expect(computeRoutes).toHaveBeenCalledTimes(1);
    expect(computeRoutes.mock.calls[0]![0].intermediates).toHaveLength(MAX_ROAD_ROUTE_STOPS - 2);
  });

  it("returns null when Google found no route or an empty path", async () => {
    expect(await roadPath(fakeLib({ routes: undefined }).lib, stops(3))).toBeNull();
    expect(await roadPath(fakeLib({ routes: [] }).lib, stops(3))).toBeNull();
    expect(await roadPath(fakeLib({ routes: [{}] }).lib, stops(3))).toBeNull();
    expect(await roadPath(fakeLib({ routes: [{ path: [] }] }).lib, stops(3))).toBeNull();
  });

  it("lets a refusal from Google reject, for the map to fall back to straight lines", async () => {
    const { lib } = fakeLib(new Error("ROUTES_COMPUTE_ROUTES: PERMISSION_DENIED"));
    await expect(roadPath(lib, stops(3))).rejects.toThrow("PERMISSION_DENIED");
  });
});

describe("driveTime", () => {
  it("asks for the time and distance from one point to another", async () => {
    const { lib, computeRoutes } = fakeLib({ routes: [{ durationMillis: 720_000, distanceMeters: 5_000 }] });
    expect(await driveTime(lib, stop(0), stop(5))).toEqual({ minutes: 12, km: 5 });
    const req = computeRoutes.mock.calls[0]![0];
    expect(req.origin).toEqual(stop(0));
    expect(req.destination).toEqual(stop(5));
    expect(req.travelMode).toBe("DRIVING");
    expect(req.fields).toEqual(["durationMillis", "distanceMeters"]);
    expect(req.intermediates).toBeUndefined();
  });

  it("rounds to whole minutes and never says less than 1", async () => {
    expect(await driveTime(fakeLib({ routes: [{ durationMillis: 89_000, distanceMeters: 100 }] }).lib, stop(0), stop(1))).toMatchObject({ minutes: 1 });
    expect(await driveTime(fakeLib({ routes: [{ durationMillis: 91_000, distanceMeters: 100 }] }).lib, stop(0), stop(1))).toMatchObject({ minutes: 2 });
    expect(await driveTime(fakeLib({ routes: [{ durationMillis: 5_000, distanceMeters: 10 }] }).lib, stop(0), stop(1))).toMatchObject({ minutes: 1 });
  });

  it("gives kilometres from metres", async () => {
    expect(await driveTime(fakeLib({ routes: [{ durationMillis: 600_000, distanceMeters: 12_340 }] }).lib, stop(0), stop(1))).toMatchObject({ km: 12.34 });
  });

  it("returns null when there is no route or no time or distance", async () => {
    expect(await driveTime(fakeLib({ routes: undefined }).lib, stop(0), stop(1))).toBeNull();
    expect(await driveTime(fakeLib({ routes: [] }).lib, stop(0), stop(1))).toBeNull();
    expect(await driveTime(fakeLib({ routes: [{ distanceMeters: 100 }] }).lib, stop(0), stop(1))).toBeNull();
    expect(await driveTime(fakeLib({ routes: [{ durationMillis: null, distanceMeters: 100 }] }).lib, stop(0), stop(1))).toBeNull();
    expect(await driveTime(fakeLib({ routes: [{ durationMillis: 60_000 }] }).lib, stop(0), stop(1))).toBeNull();
  });

  it("lets a refusal from Google reject, for the map to fall back to the rough estimate", async () => {
    await expect(driveTime(fakeLib(new Error("PERMISSION_DENIED")).lib, stop(0), stop(1))).rejects.toThrow("PERMISSION_DENIED");
  });
});
