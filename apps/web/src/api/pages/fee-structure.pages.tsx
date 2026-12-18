import { FeeStructure } from "../../screens/admin/FeeStructure";
import { FeeStructureReport } from "../../screens/admin/FeeStructureReport";
import { OptionalFees } from "../../screens/admin/OptionalFees";
import { TransportPrices } from "../../screens/admin/TransportPrices";
import { TransportReport } from "../../screens/admin/TransportReport";
import type { AreaPages } from "./types";

/**
 * The Fee structure sheet: fees by heading, an amount per term. It is opened from Fees (which it replaces the per-term fee items list of), so it
 * has a route and no menu entry of its own; the Fees entry gates it. Optional fees (who takes each) and Billed per fee (what a term billed per
 * heading and fee) are opened from it and from Fees, and are gated the same way. Transport prices (the fare bands and each stop's band) and the
 * Transport report are opened from Fee structure and from Fleet, and are gated by the Fees entry too: fare bands are money. The API decides who may read and change fees.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/fee-structure", menu: "admin/fees", inMenu: false, element: <FeeStructure /> },
    { path: "admin/optional-fees", menu: "admin/fees", inMenu: false, element: <OptionalFees /> },
    { path: "admin/fee-structure-report", menu: "admin/fees", inMenu: false, element: <FeeStructureReport /> },
    { path: "admin/transport-prices", menu: "admin/fees", inMenu: false, element: <TransportPrices /> },
    { path: "admin/transport-report", menu: "admin/fees", inMenu: false, element: <TransportReport /> },
  ],
};
