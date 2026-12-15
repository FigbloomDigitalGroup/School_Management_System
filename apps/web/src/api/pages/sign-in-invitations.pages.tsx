import { lazy } from "react";
import { Lazy } from "./Lazy";
import type { AreaPages } from "./types";

const BulkSignInInvitations = lazy(() => import("../../screens/admin/BulkSignInInvitations").then((m) => ({ default: m.BulkSignInInvitations })));

/**
 * Sign-in invitations (admin/sign-in-invitations): invite every staff member and guardian who has not been invited, make learner logins, and
 * see who has not signed in yet. API build only (this folder is the API build's), and a full administrator only (`ADMIN_PAGE_AREA`); the page
 * also asks for `identity.accounts.manage`. See docs/web-on-api/sign-in-invitations.md.
 */
export const pages: AreaPages = {
  admin: [{ path: "admin/sign-in-invitations", element: <Lazy><BulkSignInInvitations /></Lazy> }],
};
