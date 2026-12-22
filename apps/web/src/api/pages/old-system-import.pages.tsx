import { OldSystemImport } from "../../screens/admin/OldSystemImport";
import type { AreaPages } from "./types";

/**
 * Import from the old system: the old school system's own exports (students and parents, invoice ledger, transport report) brought in step by
 * step through the imports Figbloom already has. Opened from People, so it has a route and no menu entry of its own; the People entry gates it.
 * Each step's own API decides who may run it (importing learners, guardians, bus and activities, and Fees for the balances).
 */
export const pages: AreaPages = {
  admin: [{ path: "admin/old-system-import", menu: "admin/people", inMenu: false, element: <OldSystemImport /> }],
};
