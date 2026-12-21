import { lazy } from "react";
import type { ReportEntry } from "../../components/report/reportCatalog";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

// The attendance reports load when they are opened.
const AbsenteesReport = lazy(() => import("../../screens/admin/AbsenteesReport").then((m) => ({ default: m.AbsenteesReport })));

/**
 * The attendance reports (the reports library, attendance slice). They have routes and no menu entry of their own: they are listed under
 * "All reports" on School reports. `menu: "admin"` lets anyone who has the admin console open them (the attendance area has no page of its own
 * to gate on); the API decides who may read the registers and its refusal is shown on the page.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/attendance-absentees", menu: "admin", inMenu: false, element: <Lazy><AbsenteesReport /></Lazy> },
  ],
};

export const reportEntries: ReportEntry[] = [
  { path: "admin/attendance-absentees", title: "Daily absentee list", blurb: "Who was absent, late or excused on a day, by class, and which registers were not taken.", group: "Attendance" },
];
