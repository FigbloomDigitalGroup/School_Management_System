import type { ReportEntry } from "../../components/report/reportCatalog";

/**
 * The reports that were already in the product before the report library, listed in "All reports" on the School reports page. This file
 * registers no pages (each of these has its own area's file); it only names them. New report slices add their own `reports-<area>.pages.tsx`.
 */
export const reportEntries: ReportEntry[] = [
  { path: "admin/fees", title: "Fees and collection", blurb: "Billed, paid and outstanding this term, the largest balances and overpayments.", group: "Finance" },
  { path: "admin/fee-structure-report", title: "Fee structure report", blurb: "What each fee bills, to whom, for the term chosen.", group: "Finance" },
  { path: "admin/transport-report", title: "Transport report", blurb: "Who is billed for transport, by band, and who is not.", group: "Finance" },
  { path: "admin/uniform-report", title: "Uniform report", blurb: "Uniform sold and billed, and what is still to be collected.", group: "Finance" },
  { path: "admin/activity-report", title: "Activities report", blurb: "What each activity billed, who is in each, and who was not billed.", group: "Finance" },
  { path: "admin/performance", title: "Performance over time", blurb: "How class means, subjects and grades moved from exam to exam.", group: "Academic" },
  { path: "admin/report-cards", title: "Report cards", blurb: "Draft, publish and send each learner's term report card.", group: "Academic" },
  { path: "admin/medical", title: "Sick bay and medical", blurb: "Visits, medication and the sick-bay reports.", group: "People and operations" },
  { path: "admin/inventory", title: "Inventory and stock", blurb: "Stock levels, usage, spend and cost per meal.", group: "People and operations" },
  { path: "admin/visitors", title: "Visitors", blurb: "Who is at the gate and who has been.", group: "People and operations" },
];
