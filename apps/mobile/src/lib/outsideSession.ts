/**
 * The people who belong to no school: an organization administrator and a platform administrator (FIG-1904). Like the staff, their
 * screens are all live data, so nothing is saved for them and with no signal they get the "No connection" page.
 */
export interface OrgSession {
  role: "org_admin";
  accent: string;
  profileId: string;
  fullName: string;
  /** The organizations they run. Never empty: an organization administrator with none has nothing to open. */
  organizations: { id: string; name: string; slug: string; status: "pending" | "active" | "suspended" | "rejected" }[];
}

export interface PlatformSession {
  role: "super_admin";
  accent: string;
  profileId: string;
  fullName: string;
}
