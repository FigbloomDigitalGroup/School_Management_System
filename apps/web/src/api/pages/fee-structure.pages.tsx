import { FeeStructure } from "../../screens/admin/FeeStructure";
import type { AreaPages } from "./types";

/**
 * The Fee structure sheet: fees by heading, an amount per term. It is opened from Fees (which it replaces the per-term fee items list of), so it
 * has a route and no menu entry of its own; the Fees entry gates it. The API decides who may read and change fees.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/fee-structure", menu: "admin/fees", inMenu: false, element: <FeeStructure /> },
  ],
};
