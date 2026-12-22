import { lazy } from "react";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";
import type { ReportEntry } from "../../components/report/reportCatalog";

const BusRidersReport = lazy(() => import("../../screens/admin/BusRidersReport").then((m) => ({ default: m.BusRidersReport })));

/**
 * The transport reports of the report library. Bus riders (who rides each route and where they get on, one route to a printed page, with Print
 * and CSV) has a route and no menu entry of its own: it is opened from Fleet and from "All reports", and the Fleet entry gates it (the Transport
 * area), as it gates the Fleet screen that shows the same riders. The Transport report, which is about what transport billed, is registered with
 * the fee pages and listed in reports-existing.pages.tsx. The API still decides what each person may read.
 */
export const pages: AreaPages = {
  admin: [{ path: "admin/bus-riders-report", menu: "admin/fleet", inMenu: false, element: <Lazy><BusRidersReport /></Lazy> }],
};

export const reportEntries: ReportEntry[] = [
  { path: "admin/bus-riders-report", title: "Bus riders", blurb: "Who rides each route and where they get on, in stop order, one route to a printed page.", group: "People and operations" },
];
