import { useContext, useEffect } from "react";
import { StyleSheet, Text, View } from "react-native";
import { render, screen } from "@testing-library/react-native";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { SAVED_COPY_MESSAGE, SavedCopyFrame } from "./OfflineNotice";
import { useTabBarStyle } from "../navShared";
import { HEADER_PADDING_TOP } from "../theme";
import { useTheme } from "../ui/ThemeContext";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => jest.requireActual("../navTestUtils").fakeNative());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

/**
 * Android 15 and later draw the app behind the status bar and the navigation bar, so the coloured header band and the tab
 * bar have to make room for them (the header band and the tab bar overlapped the clock and the gesture line). With no
 * room to make (an older Android, a test) both are exactly what they were.
 */

const insets = (top: number, bottom: number): EdgeInsets => ({ top, bottom, left: 0, right: 0 });
const phone = (value: EdgeInsets | null, ui: React.ReactElement) => render(<SafeAreaInsetsContext.Provider value={value}>{ui}</SafeAreaInsetsContext.Provider>);

function Header() {
  const { s } = useTheme();
  return <View testID="header" style={[s.header, { backgroundColor: "#7A1F2B" }]} />;
}
const headerPadding = () => StyleSheet.flatten(screen.getByTestId("header").props.style).paddingTop;

function TabBar() {
  return <View testID="bar" style={useTabBarStyle()} />;
}
const bar = () => StyleSheet.flatten(screen.getByTestId("bar").props.style);

function TopSeen() {
  return <Text testID="top">{String(useContext(SafeAreaInsetsContext)?.top)}</Text>;
}

describe("the header band", () => {
  it("starts below the status bar", () => {
    phone(insets(40, 0), <Header />);
    expect(headerPadding()).toBe(HEADER_PADDING_TOP + 40);
  });

  it("is unchanged where the system keeps the app out from behind the bar, or there is no inset to read", () => {
    phone(insets(0, 0), <Header />);
    expect(headerPadding()).toBe(HEADER_PADDING_TOP);
    screen.unmount();
    render(<Header />);
    expect(headerPadding()).toBe(HEADER_PADDING_TOP);
  });

  it("keeps every other header style, and colours it as asked", () => {
    phone(insets(40, 0), <Header />);
    const style = StyleSheet.flatten(screen.getByTestId("header").props.style);
    expect(style).toMatchObject({ paddingHorizontal: 16, paddingBottom: 16, backgroundColor: "#7A1F2B" });
  });
});

describe("the tab bar", () => {
  it("is as tall as it always was, plus the navigation bar or gesture line under it", () => {
    phone(insets(0, 34), <TabBar />);
    expect(bar()).toEqual({ height: 62 + 34, paddingBottom: 8 + 34, paddingTop: 6 });
  });

  it("is unchanged with no bar under it, or no inset to read", () => {
    phone(insets(24, 0), <TabBar />);
    expect(bar()).toEqual({ height: 62, paddingBottom: 8, paddingTop: 6 });
    screen.unmount();
    render(<TabBar />);
    expect(bar()).toEqual({ height: 62, paddingBottom: 8, paddingTop: 6 });
  });
});

describe("the saved-copy notice", () => {
  const frame = (saved: boolean, child: React.ReactElement) => (
    <SavedCopyFrame saved={saved} statusColor="#4A121B" onRetry={() => {}} retrying={false}>{child}</SavedCopyFrame>
  );

  it("takes the room under the status bar, in the school's colour, and tells the screens below it there is none left", () => {
    const view = phone(insets(40, 20), frame(true, <TopSeen />));
    expect(screen.getByText(SAVED_COPY_MESSAGE)).toBeTruthy();
    expect(screen.getByTestId("top").props.children).toBe("0");
    const strip = view.toJSON() as unknown as { type: string; props: { style: object } }[];
    expect(StyleSheet.flatten(strip[0]!.props.style)).toEqual({ height: 40, backgroundColor: "#4A121B" });
  });

  it("leaves the screens' inset alone while it is not showing", () => {
    phone(insets(40, 20), frame(false, <TopSeen />));
    expect(screen.queryByText(SAVED_COPY_MESSAGE)).toBeNull();
    expect(screen.getByTestId("top").props.children).toBe("40");
  });

  it("does not remount the app when it comes and goes", () => {
    const mounted = jest.fn();
    function Probe() {
      useEffect(() => { mounted(); }, []);
      return null;
    }
    const view = phone(insets(40, 20), frame(false, <Probe />));
    view.rerender(<SafeAreaInsetsContext.Provider value={insets(40, 20)}>{frame(true, <Probe />)}</SafeAreaInsetsContext.Provider>);
    view.rerender(<SafeAreaInsetsContext.Provider value={insets(40, 20)}>{frame(false, <Probe />)}</SafeAreaInsetsContext.Provider>);
    expect(mounted).toHaveBeenCalledTimes(1);
  });
});
