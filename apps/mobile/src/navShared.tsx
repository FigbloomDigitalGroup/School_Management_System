import { useContext, useMemo } from "react";
import { DarkTheme, DefaultTheme } from "@react-navigation/native";
import type { LucideIcon } from "lucide-react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { themes } from "./theme";

/**
 * React Navigation's own colours: the page behind a transition, the tab bar's card and its edge. Light is the
 * library's default with the app's page colour; dark is the app's dark surfaces, so a screen sliding in never
 * flashes a light page. Shared by the family/driver navigator and the teacher's.
 */
export const NAV_THEME = {
  light: { ...DefaultTheme, colors: { ...DefaultTheme.colors, background: themes.light.t.appSurface.page } },
  dark: {
    ...DarkTheme,
    colors: {
      ...DarkTheme.colors,
      primary: themes.dark.t.appSurface.ink,
      background: themes.dark.t.appSurface.page,
      card: themes.dark.t.appSurface.card,
      text: themes.dark.t.appSurface.ink,
      border: themes.dark.t.appSurface.line,
    },
  },
};

/**
 * The tab bar's style, shared by every navigator. The bar is a fixed height (labels stay put under large system text), and
 * setting a height replaces the room React Navigation would otherwise leave for the navigation bar or gesture line, so that
 * room is added here: without it Android 15 and later draw the gesture line over the labels. Where the system keeps the app
 * clear of that bar the inset is 0 and this is the bar it always was.
 */
export function useTabBarStyle() {
  const bottom = useContext(SafeAreaInsetsContext)?.bottom ?? 0;
  return useMemo(() => ({ height: 62 + bottom, paddingBottom: 8 + bottom, paddingTop: 6 }), [bottom]);
}

export const tabIcon = (Icon: LucideIcon) => ({
  tabBarIcon: ({ color, size }: { color: string; size: number }) => <Icon color={color} size={size} />,
});
