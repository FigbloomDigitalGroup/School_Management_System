import { Children, Fragment, createContext, isValidElement, useContext, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

/**
 * Stand-ins for the three React Navigation libraries, for a test of a navigator file (a console's shell). The libraries ship ES
 * modules Jest does not transform and need native screens, and what such a test asks is "what does each console list and open",
 * not how the library draws a tab bar. The stand-ins keep what the shells use: a tab bar with one button per tab, a stack that
 * `navigate` pushes onto and `goBack` pops, `route.params`, and `useNavigation`. This file has no tests of its own.
 *
 *     jest.mock("@react-navigation/native", () => jest.requireActual("./navTestUtils").fakeNative());
 *     jest.mock("@react-navigation/bottom-tabs", () => jest.requireActual("./navTestUtils").fakeTabs());
 *     jest.mock("@react-navigation/native-stack", () => jest.requireActual("./navTestUtils").fakeStack());
 */

interface Navigation { navigate: (name: string, params?: object) => void; goBack: () => void }
type ScreenElement = ReactElement<{ name: string; children?: (props: { navigation: Navigation; route: { params?: object } }) => ReactNode }>;

const NavCtx = createContext<Navigation | null>(null);
const NO_NAVIGATION: Navigation = { navigate: () => {}, goBack: () => {} };

/** The `<Screen>` elements among a navigator's children, looking through fragments (a console passes its own screens that way). */
function screensOf(children: ReactNode): ScreenElement[] {
  const found: ScreenElement[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === Fragment) found.push(...screensOf((child.props as { children?: ReactNode }).children));
    else found.push(child as ScreenElement);
  });
  return found;
}

export function fakeNative() {
  return {
    __esModule: true,
    NavigationContainer: ({ children }: { children: ReactNode }) => children,
    DefaultTheme: { colors: {} },
    DarkTheme: { colors: {} },
    useNavigation: () => useContext(NavCtx) ?? NO_NAVIGATION,
  };
}

export function fakeStack() {
  const Navigator = ({ children }: { children: ReactNode }) => {
    const screens = screensOf(children);
    const [stack, setStack] = useState<{ name: string; params?: object }[]>([{ name: screens[0]?.props.name ?? "" }]);
    const top = stack[stack.length - 1];
    const navigation: Navigation = {
      navigate: (name, params) => setStack((now) => [...now, { name, params }]),
      goBack: () => setStack((now) => (now.length > 1 ? now.slice(0, -1) : now)),
    };
    const render = screens.find((s) => s.props.name === top?.name)?.props.children;
    return <NavCtx.Provider value={navigation}>{typeof render === "function" ? render({ navigation, route: { params: top?.params } }) : null}</NavCtx.Provider>;
  };
  return { __esModule: true, createNativeStackNavigator: () => ({ Navigator, Screen: () => null }) };
}

export function fakeTabs() {
  const Navigator = ({ children }: { children: ReactNode }) => {
    const screens = screensOf(children);
    const [active, setActive] = useState(screens[0]?.props.name ?? "");
    const render = screens.find((s) => s.props.name === active)?.props.children;
    return (
      <View>
        {typeof render === "function" ? render({ navigation: NO_NAVIGATION, route: {} }) : null}
        <View accessibilityRole="tablist">
          {screens.map((s) => (
            <Pressable key={s.props.name} accessibilityRole="tab" onPress={() => setActive(s.props.name)}><Text>{s.props.name}</Text></Pressable>
          ))}
        </View>
      </View>
    );
  };
  return { __esModule: true, createBottomTabNavigator: () => ({ Navigator, Screen: () => null }) };
}
