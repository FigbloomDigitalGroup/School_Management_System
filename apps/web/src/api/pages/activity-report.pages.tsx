import { ActivityReport } from "../../screens/admin/ActivityReport";
import type { AreaPages } from "./types";

/**
 * The Activities report: what each activity billed for a term, and the members not billed (fee structure slice 3). It is opened from Fees and from
 * Sports & activities, so it has a route and no menu entry of its own; the Fees entry gates it, as it gates the other fee reports. The API decides
 * who may read it.
 */
export const pages: AreaPages = {
  admin: [{ path: "admin/activity-report", menu: "admin/fees", inMenu: false, element: <ActivityReport /> }],
};
