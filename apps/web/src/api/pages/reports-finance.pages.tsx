import { lazy } from "react";
import type { ReportEntry } from "../../components/report/reportCatalog";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

// The finance reports load when they are opened.
const FeeBalancesReport = lazy(() => import("../../screens/admin/FeeBalancesReport").then((m) => ({ default: m.FeeBalancesReport })));
const FeeStatementReport = lazy(() => import("../../screens/admin/FeeStatementReport").then((m) => ({ default: m.FeeStatementReport })));
const CollectionsReport = lazy(() => import("../../screens/admin/CollectionsReport").then((m) => ({ default: m.CollectionsReport })));

/**
 * The finance reports (fee balances, learner fee statement, collections). They are opened from the School reports page ("All reports") and from
 * Fees, so each has a route and no menu entry of its own: the Fees entry gates them, as it gates the other fee reports. The API decides who may
 * read the figures.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/fee-balances", menu: "admin/fees", inMenu: false, element: <Lazy><FeeBalancesReport /></Lazy> },
    { path: "admin/fee-statement", menu: "admin/fees", inMenu: false, element: <Lazy><FeeStatementReport /></Lazy> },
    { path: "admin/collections", menu: "admin/fees", inMenu: false, element: <Lazy><CollectionsReport /></Lazy> },
  ],
};

export const reportEntries: ReportEntry[] = [
  { path: "admin/fee-balances", title: "Fee balances", blurb: "Who owes what for a term, by class, largest balance first. Print or download.", group: "Finance" },
  { path: "admin/fee-statement", title: "Learner fee statement", blurb: "One learner's invoices and payments across all terms, with a running balance, to hand to a parent.", group: "Finance" },
  { path: "admin/collections", title: "Collections", blurb: "Money received between two days, by day and payment method, with every payment listed.", group: "Finance" },
];
