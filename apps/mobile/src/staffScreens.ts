import { Bell, Box, CalendarOff, MessageSquare, Eye, HandCoins } from "lucide-react-native";
import { NAV, type AdminArea } from "@figbloom/shared";
import { webUrlFor, type ConsoleScreen, type ScreenDetails } from "./consoleScreens";

/**
 * Other staff's own console on the phone (FIG-1904): the pages of the web's (NAV.staff) that the phone can offer. Visitors,
 * Notices, Chats, My leave and My items are the phone's own screens; Loans stays on the web. "Account" is a tab, not a row.
 */
export const STAFF_DETAILS: ScreenDetails = {
  "staff/visitors": { blurb: "The visitor log at the gate and reception", icon: Eye },
  "staff/notices": { blurb: "Notices from the school", icon: Bell },
  "staff/chats": { blurb: "Your chats with parents and colleagues", icon: MessageSquare },
  "staff/leave": { blurb: "Apply for leave and follow it", icon: CalendarOff },
  "staff/loans": { blurb: "Your loans from the school", icon: HandCoins },
  "staff/items": { blurb: "What the school has issued to you", icon: Box },
};

/** The phone's own screen for a page, by its name in the staff stack. */
const PHONE_SCREEN: Record<string, string> = {
  "staff/visitors": "Visitors",
  "staff/notices": "Notices",
  "staff/chats": "Chats",
  "staff/items": "Items",
  "staff/leave": "MyLeave",
};

/** What decides whether a page is listed at all, as the web decides it (App.tsx StaffShell). */
export interface StaffListing {
  /** The admin areas this person holds: the visitor log is listed only to those who hold the visitors area. */
  adminAreas: readonly AdminArea[];
  /** Figbloom HR says this person applies for leave through it (hrScreensFor): other staff had no leave page before HR. */
  staffLeave: boolean;
}

/**
 * The staff console's rows for this person. The web also lists "My HR" when Figbloom HR is on for the school; that needs HR's own
 * status, which the phone does not ask for yet, so it is left to the web.
 */
export function staffScreensFor({ adminAreas, staffLeave }: StaffListing): ConsoleScreen[] {
  return NAV.staff.flatMap((item): ConsoleScreen[] => {
    const details = STAFF_DETAILS[item.to];
    if (!details) return [];
    if (item.to === "staff/visitors" && !adminAreas.includes("visitors")) return [];
    if (item.to === "staff/leave" && !staffLeave) return [];
    return [{ to: item.to, label: item.label, group: item.group, blurb: details.blurb, icon: details.icon, phone: PHONE_SCREEN[item.to] }];
  });
}

/** Where a page is on the web, in the school at `slug`. */
export const staffWebUrl = (slug: string, to: string): string => webUrlFor(`/s/${slug}`, to);
