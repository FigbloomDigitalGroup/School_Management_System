import type { Route } from "@figbloom/shared";
import type { ConfirmOptions } from "../../components/ui/Confirm";

/**
 * Edit and archive a bus route on the Fleet page (`PATCH .../transport-routes/{routeId}`, `POST .../transport-routes/{routeId}/archive`).
 * The words a person reads before archiving, and what an edit sends. Pure: Fleet.tsx owns the window, the confirmation and the calls.
 * "Delete" is "Archive" (owner decision N10): nothing is deleted and there is no way back from the screen.
 */

export function archiveRouteConfirm(name: string): ConfirmOptions {
  return {
    title: `Archive ${name}?`,
    body:
      "The route leaves this page and can no longer be given riders, stops, buses or trips. Nothing is deleted: its past trips and invoices are kept. A bus on this route keeps its driver and has no route: give it another route before its driver's next trip. A route that learners still ride, or that has a bus on a trip right now, cannot be archived: move its riders to another route first. Its name stays taken. This cannot be undone.",
    confirmLabel: "Archive",
    danger: true,
  };
}

/**
 * What an edit sends: only the fields that changed (the name trimmed, the description trimmed, an empty description clears it), or
 * `null` when nothing changed or the name is blank, so Save stays off.
 */
export function routeEdits(route: Pick<Route, "name" | "description">, name: string, description: string): { name?: string; description?: string } | null {
  const n = name.trim();
  if (!n) return null;
  const d = description.trim();
  const out: { name?: string; description?: string } = {};
  if (n !== route.name) out.name = n;
  if (d !== (route.description ?? "")) out.description = d;
  return Object.keys(out).length > 0 ? out : null;
}
