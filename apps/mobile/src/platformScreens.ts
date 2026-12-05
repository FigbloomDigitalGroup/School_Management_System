import { Activity, BookOpen, Flag, Gauge, Landmark, Receipt, RefreshCw, School, ScrollText, VenetianMask } from "lucide-react-native";
import { NAV } from "@figbloom/shared";
import { webUrlFor, type ConsoleScreen, type ScreenDetails } from "./consoleScreens";

/**
 * The platform console's areas on the phone (FIG-1904): the pages of the web's (NAV.super_admin). None has a phone screen yet, so
 * each opens the "not on the phone yet" page that names it; the real screens come in a later milestone.
 */
export const PLATFORM_DETAILS: ScreenDetails = {
  "/platform/tenants": { blurb: "Every school on Figbloom, their plan and status", icon: School },
  "/platform/organizations": { blurb: "Organizations, and the sign-ups waiting for approval", icon: Landmark },
  "/platform/curriculum": { blurb: "The curricula and grading schemes schools choose from", icon: BookOpen },
  "/platform/health": { blurb: "Whether the system is up and keeping up", icon: Activity },
  "/platform/usage": { blurb: "How much of the platform is being used", icon: Gauge },
  "/platform/incidents": { blurb: "Incidents, open and resolved", icon: Flag },
  "/platform/subscriptions": { blurb: "Each school's subscription and renewal", icon: RefreshCw },
  "/platform/invoices": { blurb: "What has been billed and paid", icon: Receipt },
  "/platform/impersonation": { blurb: "When staff acted as someone else, and why", icon: VenetianMask },
  "/platform/audit": { blurb: "Who did what on the platform, and when", icon: ScrollText },
};

export const PLATFORM_SCREENS: readonly ConsoleScreen[] = NAV.super_admin.map((item) => ({
  to: item.to,
  label: item.label,
  group: item.group,
  blurb: PLATFORM_DETAILS[item.to]?.blurb ?? "Open it on the web",
  icon: PLATFORM_DETAILS[item.to]?.icon ?? Activity,
}));

/** Where an area is on the web: the platform's pages have absolute addresses. */
export const platformWebUrl = (to: string): string => webUrlFor("", to);
