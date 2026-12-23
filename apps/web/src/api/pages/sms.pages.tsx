import { lazy } from "react";
import { smsCapabilities } from "@figbloom/shared";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

const SmsMessages = lazy(() => import("../../screens/admin/SmsMessages").then((m) => ({ default: m.SmsMessages })));

/**
 * Text messages (admin/sms): the school's texts to parents, used and left this month, and the log. API build only (this folder is the API
 * build's), and a full administrator only (`ADMIN_PAGE_AREA`); the log also asks for `identity.accounts.manage`. See docs/web-on-api/sms.md.
 */
export const pages: AreaPages = {
  admin: smsCapabilities().textMessagesPage ? [{ path: "admin/sms", element: <Lazy><SmsMessages /></Lazy> }] : [],
};
