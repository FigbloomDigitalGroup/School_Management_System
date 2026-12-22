import { describe, expect, it } from "vitest";
import { decideBusChange, type BusPlan, type CurrentBus } from "./homeBusChange";

const R1 = "route-1";
const R2 = "route-2";
const S1 = "stop-1";
const S2 = "stop-2";

const rides = (routeId: string, stopId: string | null): CurrentBus => ({ known: true, ride: { routeId, stopId } });
const noBus: CurrentBus = { known: true, ride: null };
const unknown: CurrentBus = { known: false };

const plain = (routeId: string, stopId: string | null = null): BusPlan => ({ routeId, stopId });
const join = (routeId: string, stopId: string): BusPlan => ({ routeId, suggestion: { kind: "join", routeId, stopId } });
const newStop = (routeId: string): BusPlan => ({ routeId, suggestion: { kind: "new_stop", routeId } });

describe("decideBusChange: Manage learner, School bus", () => {
  describe("Doesn't take the bus", () => {
    it("takes a learner who rides off the bus", () => {
      expect(decideBusChange({ mode: "none", plan: null, current: rides(R1, S1) })).toBe("unassign");
    });

    it("takes off a rider who has no stop yet as well", () => {
      expect(decideBusChange({ mode: "none", plan: null, current: rides(R1, null) })).toBe("unassign");
    });

    it("does nothing for a learner who is not on the bus", () => {
      expect(decideBusChange({ mode: "none", plan: null, current: noBus })).toBe("keep");
    });

    it("never takes anyone off when the learner's bus could not be read (a save of only the address must not remove a rider)", () => {
      expect(decideBusChange({ mode: "none", plan: null, current: unknown })).toBe("keep");
    });
  });

  describe("Choose from the home pin", () => {
    it("with no pin or no suggestion changes nothing, whether or not the learner rides (it is not 'no bus')", () => {
      for (const current of [rides(R1, S1), rides(R1, null), noBus, unknown]) {
        expect(decideBusChange({ mode: "auto", plan: null, current })).toBe("keep");
      }
    });

    it("joins the suggested stop when it is a different one", () => {
      expect(decideBusChange({ mode: "auto", plan: join(R1, S2), current: rides(R1, S1) })).toBe("assign");
      expect(decideBusChange({ mode: "auto", plan: join(R2, S1), current: rides(R1, S1) })).toBe("assign");
      expect(decideBusChange({ mode: "auto", plan: join(R1, S1), current: noBus })).toBe("assign");
    });

    it("sends nothing when the suggested stop is the one the learner already uses", () => {
      expect(decideBusChange({ mode: "auto", plan: join(R1, S1), current: rides(R1, S1) })).toBe("keep");
    });

    it("always adds a suggested new stop, even on the route the learner rides", () => {
      expect(decideBusChange({ mode: "auto", plan: newStop(R1), current: rides(R1, S1) })).toBe("assign");
      expect(decideBusChange({ mode: "auto", plan: newStop(R1), current: rides(R1, null) })).toBe("assign");
      expect(decideBusChange({ mode: "auto", plan: newStop(R1), current: noBus })).toBe("assign");
    });
  });

  describe("a route chosen by hand", () => {
    it("sends nothing when the route and stop are the learner's own (an address-only save leaves the assignment alone)", () => {
      expect(decideBusChange({ mode: "route", plan: plain(R1, S1), current: rides(R1, S1) })).toBe("keep");
      expect(decideBusChange({ mode: "route", plan: plain(R1, null), current: rides(R1, null) })).toBe("keep");
      expect(decideBusChange({ mode: "route", plan: { routeId: R1 }, current: rides(R1, null) })).toBe("keep");
    });

    it("sends the change when the stop differs, including to and from 'no stop yet'", () => {
      expect(decideBusChange({ mode: "route", plan: plain(R1, S2), current: rides(R1, S1) })).toBe("assign");
      expect(decideBusChange({ mode: "route", plan: plain(R1, null), current: rides(R1, S1) })).toBe("assign");
      expect(decideBusChange({ mode: "route", plan: plain(R1, S1), current: rides(R1, null) })).toBe("assign");
    });

    it("sends the change when the route differs, even at a stop with the same id", () => {
      expect(decideBusChange({ mode: "route", plan: plain(R2, S1), current: rides(R1, S1) })).toBe("assign");
      expect(decideBusChange({ mode: "route", plan: plain(R2, null), current: rides(R1, null) })).toBe("assign");
    });

    it("puts a learner with no bus on the route chosen", () => {
      expect(decideBusChange({ mode: "route", plan: plain(R1, S1), current: noBus })).toBe("assign");
      expect(decideBusChange({ mode: "route", plan: plain(R1), current: noBus })).toBe("assign");
    });

    it("writes the choice when the learner's bus could not be read (the API answers for itself)", () => {
      expect(decideBusChange({ mode: "route", plan: plain(R1, S1), current: unknown })).toBe("assign");
      expect(decideBusChange({ mode: "auto", plan: join(R1, S1), current: unknown })).toBe("assign");
    });
  });
});
