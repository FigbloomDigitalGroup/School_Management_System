import { lazy } from "react";
import type { ReportEntry } from "../../components/report/reportCatalog";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

const ClassResultsSheet = lazy(() => import("../../screens/admin/ClassResultsSheet").then((m) => ({ default: m.ClassResultsSheet })));
const SubjectAnalysis = lazy(() => import("../../screens/admin/SubjectAnalysis").then((m) => ({ default: m.SubjectAnalysis })));
const LearnerResultsHistory = lazy(() => import("../../screens/admin/LearnerResultsHistory").then((m) => ({ default: m.LearnerResultsHistory })));

/**
 * The academic reports (School reports > All reports): results as the office reads and prints them. They are opened from the School reports page,
 * so each has a route and no menu entry of its own; Performance gates them (the Academics area), as it gates the other results screens. The API
 * decides who may read the marks, and its refusal is shown on the page.
 */
export const pages: AreaPages = {
  admin: [
    { path: "admin/class-results", menu: "admin/performance", inMenu: false, element: <Lazy><ClassResultsSheet /></Lazy> },
    { path: "admin/subject-analysis", menu: "admin/performance", inMenu: false, element: <Lazy><SubjectAnalysis /></Lazy> },
    { path: "admin/learner-results", menu: "admin/performance", inMenu: false, element: <Lazy><LearnerResultsHistory /></Lazy> },
  ],
};

export const reportEntries: ReportEntry[] = [
  { path: "admin/class-results", title: "Class results sheet", blurb: "One exam for a class: every learner's marks, total, mean, grade and position, to print or open in a spreadsheet.", group: "Academic" },
  { path: "admin/subject-analysis", title: "Subject analysis", blurb: "For an exam: each subject's learners marked, mean, highest and lowest mark, and marks in each grade band.", group: "Academic" },
  { path: "admin/learner-results", title: "Learner results history", blurb: "One learner, exam by exam this year: marks, grades, class mean and class position, to hand to a parent.", group: "Academic" },
];
