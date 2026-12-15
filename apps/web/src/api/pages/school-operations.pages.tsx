import { lazy } from "react";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

const SchoolOperations = lazy(() => import("../../screens/admin/SchoolOperations").then((m) => ({ default: m.SchoolOperations })));

/**
 * School operations (FIG-1883: exeats, library, boarding, NEMIS): opened from School settings or People on the API build,
 * gated under admin/settings just as bank reconciliation is gated under admin/fees.
 */
export const pages: AreaPages = {
  admin: [{ path: "admin/operations", menu: "admin/settings", inMenu: false, element: <Lazy><SchoolOperations /></Lazy> }],
};
