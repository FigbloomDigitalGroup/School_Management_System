import { Activity, BookOpen, Flag, Gauge, Landmark, MessageSquare, Receipt, RefreshCw, School, ScrollText, VenetianMask } from "lucide-react-native";
import { NAV } from "@figbloom/shared";
import { webUrlFor, type ConsoleScreen, type ScreenDetails } from "./consoleScreens";

/**
 * The platform console's areas on the phone (FIG-1904): every active platform page opens on the phone;
 * Curriculum (unimplemented/retired on API), Impersonation (security/web-only) and SMS (limits are set on the web) stay on the web.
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
  "/platform/sms": { blurb: "Each school's monthly text limit and use", icon: MessageSquare },
  "/platform/impersonation": { blurb: "When staff acted as someone else, and why", icon: VenetianMask },
  "/platform/audit": { blurb: "Who did what on the platform, and when", icon: ScrollText },
};

const PHONE_SCREEN: Record<string, string> = {
  "/platform/tenants": "PlatformTenants",
  "/platform/organizations": "PlatformOrganizations",
  "/platform/health": "PlatformHealth",
  "/platform/usage": "PlatformUsage",
  "/platform/incidents": "PlatformIncidents",
  "/platform/subscriptions": "PlatformSubscriptions",
  "/platform/invoices": "PlatformInvoices",
  "/platform/audit": "PlatformAudit",
};

export const PLATFORM_SCREENS: readonly ConsoleScreen[] = NAV.super_admin.map((item) => ({
  to: item.to,
  label: item.label,
  group: item.group,
  blurb: PLATFORM_DETAILS[item.to]?.blurb ?? "Open it on the web",
  icon: PLATFORM_DETAILS[item.to]?.icon ?? Activity,
  phone: PHONE_SCREEN[item.to],
}));

/** Where an area is on the web: the platform's pages have absolute addresses. */
export const platformWebUrl = (to: string): string => webUrlFor("", to);
