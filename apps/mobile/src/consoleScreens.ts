import type { LucideIcon } from "lucide-react-native";
import { SITE_ORIGIN } from "@figbloom/shared";

/**
 * One area of a console, as a row on its home screen (FIG-1904). `to` and `label` are the web console's own, taken from NAV in
 * packages/shared (auth.ts), so a page added there shows up on the phone's list too; `blurb` and `icon` are the phone's.
 */
export interface ConsoleScreen {
  to: string;
  label: string;
  blurb: string;
  icon: LucideIcon;
  /** The heading the web console lists it under. */
  group?: string;
  /** The name of the phone's own screen for it, in that console's stack. Absent: it is not on the phone yet. */
  phone?: string;
}

/** What the phone says about each page of a console: the words under its name and its icon. */
export type ScreenDetails = Record<string, { blurb: string; icon: LucideIcon }>;

/**
 * The web page of an area. `base` is where that console lives on the web: "/org/acme", "/s/kijani", or "" for the platform's
 * pages, whose `to` already starts with a slash.
 */
export function webUrlFor(base: string, to: string): string {
  return `${SITE_ORIGIN}${to.startsWith("/") ? to : `${base}/${to}`}`;
}
