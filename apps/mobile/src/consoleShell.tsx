import type { ReactNode } from "react";
import { NavigationContainer } from "@react-navigation/native";
import { View } from "react-native";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { Home, User } from "lucide-react-native";
import type { ConsoleScreen } from "./consoleScreens";
import { Stack } from "./consoleStack";
import { NAV_THEME, tabIcon, useTabBarStyle } from "./navShared";
import { NotOnPhone } from "./screens/console/NotOnPhone";
import { ConsoleHome, type ConsoleHomeProps } from "./screens/console/ConsoleHome";
import { accentFor, fontSize } from "./theme";
import { useTheme } from "./ui/ThemeContext";

const Tab = createBottomTabNavigator();

type Navigate = { navigate: (screen: string, params?: object) => void };

export interface ConsoleShellProps {
  accent: string;
  home: Omit<ConsoleHomeProps, "accent" | "onOpen">;
  /** Where an area is on the web, for the rows the phone has no screen for. */
  webUrl: (screen: ConsoleScreen) => string;
  /** The phone's own screens for the rows that have one: `Stack.Screen`s named as the row's `phone`. */
  phoneScreens?: ReactNode;
  /** Optional sticky banner shown above the console navigator (e.g. org ActingForBanner). */
  banner?: ReactNode;
  /** What the Account tab shows. */
  account: ReactNode;
}

/**
 * The frame every console after the school's admin one shares for now (FIG-1904): a Home tab, which lists the console's areas
 * and opens each one (the phone's own screen when there is one, otherwise "not on the phone yet"), and an Account tab. A console's
 * own navigation file (staffNavigation, orgNavigation, platformNavigation) says what its areas are and what its Account shows.
 * Adding a console is described in PHONE_UI.md, "Adding a console".
 */
export function ConsoleShell({ accent, home, webUrl, phoneScreens, banner, account }: ConsoleShellProps) {
  const { t, scheme, accentInk } = useTheme();
  const tabBarStyle = useTabBarStyle();
  const a = accentFor(accent);

  return (
    <View style={{ flex: 1 }}>
      {banner}
      <NavigationContainer theme={NAV_THEME[scheme]}>
        <Tab.Navigator
          screenOptions={{
            headerShown: false,
            tabBarActiveTintColor: accentInk(a.deep),
            tabBarInactiveTintColor: t.appSurface.inkFaint,
            tabBarLabelStyle: { fontSize: fontSize.micro, fontWeight: "600" },
            tabBarAllowFontScaling: false,
            tabBarHideOnKeyboard: true,
            tabBarStyle,
          }}
        >
          <Tab.Screen name="Home" options={tabIcon(Home)}>
            {() => (
              <Stack.Navigator screenOptions={{ headerShown: false }}>
                <Stack.Screen name="Overview">
                  {({ navigation }: { navigation: Navigate }) => (
                    <ConsoleHome
                      {...home}
                      accent={accent}
                      onOpen={(screen) => (screen.phone
                        ? navigation.navigate(screen.phone)
                        : navigation.navigate("NotOnPhone", { area: screen.label, blurb: screen.blurb, url: webUrl(screen) }))}
                    />
                  )}
                </Stack.Screen>
                <Stack.Screen name="NotOnPhone">
                  {({ route }: { route: unknown }) => {
                    const { area, blurb, url } = (route as { params: { area: string; blurb?: string; url: string } }).params;
                    return <NotOnPhone accent={accent} area={area} blurb={blurb} url={url} />;
                  }}
                </Stack.Screen>
                {phoneScreens}
              </Stack.Navigator>
            )}
          </Tab.Screen>
          <Tab.Screen name="Account" options={tabIcon(User)}>
            {() => account}
          </Tab.Screen>
        </Tab.Navigator>
      </NavigationContainer>
    </View>
  );
}
