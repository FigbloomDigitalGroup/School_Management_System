/**
 * What saving "School bus" in Manage learner does to a learner's bus assignment.
 *
 * The editor used to write the bus on every save, and "Doesn't take the bus" wrote nothing at all, so a learner who rode stayed on the
 * route. Now the choice is compared with the bus the learner rides today, and only a real change is sent:
 *
 *  - "Doesn't take the bus" takes a learner who rides OFF the bus (the one case that removes anything);
 *  - a route and stop that are the learner's own already send nothing (a save that only changed the address must not rewrite the
 *    assignment, or fail on a route that is over its vehicle's capacity);
 *  - "Choose from the home pin" that comes up with no pin or no suggestion changes nothing: it is a wish for a suggestion, not a "no bus";
 *  - when the editor could not read the learner's bus (the caller has no transport access), it never removes anything.
 *
 * Pure, so the rules are tested without a page: apps/web/src/lib/homeBusChange.test.ts.
 */

/** What `planBus` (components/learners/HomeAndBus.tsx) came to: a route and stop to put the learner on, or a suggestion to act on. */
export interface BusPlan {
  routeId: string;
  stopId?: string | null;
  suggestion?: { kind: "join"; routeId: string; stopId: string } | { kind: "new_stop"; routeId: string };
}

/** The bus a learner rides now. `known: false`: it could not be read, so nothing is assumed (not "no bus"). */
export type CurrentBus =
  | { known: false }
  | { known: true; ride: { routeId: string; stopId: string | null } | null };

/** `assign`: write the plan; `unassign`: take the learner off the bus; `keep`: send nothing. */
export type BusChange = "keep" | "assign" | "unassign";

export function decideBusChange(input: { mode: "auto" | "none" | "route"; plan: BusPlan | null; current: CurrentBus }): BusChange {
  const { mode, plan, current } = input;

  if (!plan) {
    // No route to put them on. Only an explicit "doesn't take the bus" for a learner who rides takes anything away.
    return mode === "none" && current.known && current.ride ? "unassign" : "keep";
  }

  if (current.known && current.ride) {
    const s = plan.suggestion;
    // A suggestion to add a stop is always a change; a plain choice or a suggestion to join a stop is one only if it differs.
    const target = s ? (s.kind === "join" ? { routeId: s.routeId, stopId: s.stopId } : null) : { routeId: plan.routeId, stopId: plan.stopId ?? null };
    if (target && target.routeId === current.ride.routeId && target.stopId === current.ride.stopId) return "keep";
  }
  return "assign";
}
