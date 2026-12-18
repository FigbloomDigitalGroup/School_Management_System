import { UniformPrices } from "../../screens/admin/UniformPrices";
import { UniformReport } from "../../screens/admin/UniformReport";
import type { AreaPages } from "./types";

/**
 * Uniform (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4): the price list and the report of what was sold. Both are opened from Fees (which also
 * holds Sell uniform, on a learner's invoice row), so they have routes and no menu entry of their own; the Fees entry gates them. The API decides
 * who may read the list and who may sell and change it.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/uniform-prices", menu: "admin/fees", inMenu: false, element: <UniformPrices /> },
    { path: "admin/uniform-report", menu: "admin/fees", inMenu: false, element: <UniformReport /> },
  ],
};
