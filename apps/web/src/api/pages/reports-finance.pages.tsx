import { lazy } from "react";
import type { ReportEntry } from "../../components/report/reportCatalog";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

// The finance reports load when they are opened.
const FeeBalancesReport = lazy(() => import("../../screens/admin/FeeBalancesReport").then((m) => ({ default: m.FeeBalancesReport })));
const FeeStatementReport = lazy(() => import("../../screens/admin/FeeStatementReport").then((m) => ({ default: m.FeeStatementReport })));
const CollectionsReport = lazy(() => import("../../screens/admin/CollectionsReport").then((m) => ({ default: m.CollectionsReport })));
const FeeBreakdownReport = lazy(() => import("../../screens/admin/FeeBreakdownReport").then((m) => ({ default: m.FeeBreakdownReport })));
const IncomeExpenditureReport = lazy(() => import("../../screens/admin/IncomeExpenditureReport").then((m) => ({ default: m.IncomeExpenditureReport })));
const FeeDiscountsReport = lazy(() => import("../../screens/admin/FeeDiscountsReport").then((m) => ({ default: m.FeeDiscountsReport })));

/**
 * The finance reports (fee balances, learner fee statement, collections, fee breakdown, fee discounts, income and expenditure). They are opened from the School reports
 * page ("All reports") and from Fees, income and expenditure from Expenses too, so each has a route and no menu entry of its own: the Fees entry gates them, as it gates
 * the other fee reports. The API decides who may read the figures.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/fee-balances", menu: "admin/fees", inMenu: false, element: <Lazy><FeeBalancesReport /></Lazy> },
    { path: "admin/fee-statement", menu: "admin/fees", inMenu: false, element: <Lazy><FeeStatementReport /></Lazy> },
    { path: "admin/collections", menu: "admin/fees", inMenu: false, element: <Lazy><CollectionsReport /></Lazy> },
    { path: "admin/fee-breakdown", menu: "admin/fees", inMenu: false, element: <Lazy><FeeBreakdownReport /></Lazy> },
    { path: "admin/fee-discounts", menu: "admin/fees", inMenu: false, element: <Lazy><FeeDiscountsReport /></Lazy> },
    { path: "admin/income-expenditure", menu: "admin/fees", inMenu: false, element: <Lazy><IncomeExpenditureReport /></Lazy> },
  ],
};

export const reportEntries: ReportEntry[] = [
  { path: "admin/fee-balances", title: "Fee balances", blurb: "Who owes what for a term, by class, largest balance first. Print or download.", group: "Finance" },
  { path: "admin/fee-statement", title: "Learner fee statement", blurb: "One learner's invoices and payments across all terms, with a running balance, to hand to a parent.", group: "Finance" },
  { path: "admin/collections", title: "Collections", blurb: "Money received between two days, by day and payment method, with every payment listed.", group: "Finance" },
  { path: "admin/fee-breakdown", title: "Fee breakdown", blurb: "Every learner billed for a term with each fee they were charged, what they paid and what they owe, by class.", group: "Finance" },
  { path: "admin/fee-discounts", title: "Fee discounts", blurb: "Every discount given on a term's fees, by class: how much, the percentage, why and who gave it.", group: "Finance" },
  { path: "admin/income-expenditure", title: "Income and expenditure", blurb: "What came in and what was spent in a term, a year or between two days, and what is left over, on one page.", group: "Finance" },
];
