import { lazy } from "react";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

// The page loads when it is opened.
const Expenses = lazy(() => import("../../screens/admin/Expenses").then((m) => ({ default: m.Expenses })));

/**
 * Expenses and other income (apps/api/docs/EXPENSES.md, migration 213): a menu entry of its own under Finance, for school administrators and
 * holders of the Fees area (ADMIN_PAGE_AREA). The API decides who may read and change them.
 */
export const pages: AreaPages = {
  admin: [{ path: "admin/expenses", element: <Lazy><Expenses /></Lazy> }],
};
