import { LayoutDashboard, ScrollText, School, UserCog } from "lucide-react-native";
import { NAV, SITE_ORIGIN } from "@figbloom/shared";
import { webUrlFor, type ConsoleScreen, type ScreenDetails } from "./consoleScreens";

/**
 * The organization console's areas on the phone (FIG-1904): every page of the web's (NAV.org_admin) maps to a phone screen.
 */
export const ORG_DETAILS: ScreenDetails = {
  dashboard: { blurb: "How your schools are doing, at a glance", icon: LayoutDashboard },
  schools: { blurb: "Every school in your organization, and their administrators", icon: School },
  admins: { blurb: "Who administers the organization", icon: UserCog },
  audit: { blurb: "Who did what across the organization, and when", icon: ScrollText },
};

const PHONE_SCREEN: Record<string, string> = {
  dashboard: "OrgDashboard",
  schools: "OrgSchools",
  admins: "OrgAdmins",
  audit: "OrgAudit",
};

export const ORG_SCREENS: readonly ConsoleScreen[] = NAV.org_admin.map((item) => ({
  to: item.to,
  label: item.label,
  group: item.group,
  blurb: ORG_DETAILS[item.to]?.blurb ?? "Open it on the web",
  icon: ORG_DETAILS[item.to]?.icon ?? LayoutDashboard,
  phone: PHONE_SCREEN[item.to],
}));

/**
 * Where an area is on the web, given the addresses of the organizations this person runs. With one it is that organization's own
 * page; with several the web's organization picker comes first; with none (they could not be read) the web's sign-in finds the way.
 */
export function orgWebUrl(orgSlugs: readonly string[], to: string): string {
  if (orgSlugs.length === 1) return webUrlFor(`/org/${orgSlugs[0]}`, to);
  return `${SITE_ORIGIN}${orgSlugs.length > 1 ? "/org-picker" : "/signin"}`;
}
