import { lazy } from "react";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";
import type { ReportEntry } from "../../components/report/reportCatalog";

const ClassListReport = lazy(() => import("../../screens/admin/ClassListReport").then((m) => ({ default: m.ClassListReport })));
const EnrolmentReport = lazy(() => import("../../screens/admin/EnrolmentReport").then((m) => ({ default: m.EnrolmentReport })));
const StaffListReport = lazy(() => import("../../screens/admin/StaffListReport").then((m) => ({ default: m.StaffListReport })));
const VisitorsReport = lazy(() => import("../../screens/admin/VisitorsReport").then((m) => ({ default: m.VisitorsReport })));
const LeaveRegisterReport = lazy(() => import("../../screens/admin/LeaveRegisterReport").then((m) => ({ default: m.LeaveRegisterReport })));

/**
 * The people and operations reports: class lists, enrolment, the staff list, the visitors log and the leave register. Each is a page of its
 * own with Print and CSV (the report kit), opened from "All reports" on the School reports page and not from the menu. A report is gated by the
 * menu entry of the screen that already shows the same people (Students & staff, Visitors, Leave requests), so it is open to the same
 * administrators, and the API still decides what it returns.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/class-list-report", menu: "admin/people", inMenu: false, element: <Lazy><ClassListReport /></Lazy> },
    { path: "admin/enrolment-report", menu: "admin/people", inMenu: false, element: <Lazy><EnrolmentReport /></Lazy> },
    { path: "admin/staff-list-report", menu: "admin/people", inMenu: false, element: <Lazy><StaffListReport /></Lazy> },
    { path: "admin/visitors-report", menu: "admin/visitors", inMenu: false, element: <Lazy><VisitorsReport /></Lazy> },
    { path: "admin/leave-report", menu: "admin/leave", inMenu: false, element: <Lazy><LeaveRegisterReport /></Lazy> },
  ],
};

export const reportEntries: ReportEntry[] = [
  { path: "admin/class-list-report", title: "Class lists", blurb: "Who is in each class, numbered, one class to a printed page.", group: "People and operations" },
  { path: "admin/enrolment-report", title: "Enrolment summary", blurb: "Learners on the roll by year group and class, by gender and day or boarder.", group: "People and operations" },
  { path: "admin/staff-list-report", title: "Staff list", blurb: "Everyone on the staff now, by role, with title, subjects and contact.", group: "People and operations" },
  { path: "admin/visitors-report", title: "Visitors log", blurb: "Who came to the gate or reception between two days, who they saw, and when they came and left.", group: "People and operations" },
  { path: "admin/leave-report", title: "Leave register", blurb: "Staff leave in a range of days: who, which dates, how many days, and its status.", group: "People and operations" },
];
