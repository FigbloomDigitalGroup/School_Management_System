import type { ReactElement } from "react";
import { View } from "react-native";
import { act, render } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ThemeProvider } from "../ui/ThemeContext";

/**
 * Helpers for the tests of the UI kit (src/ui). Those tests live here, in src/components, because Jest ignores
 * src/ui (plain-Node helpers there run under Vitest). This file has no tests of its own.
 */

/**
 * Stand-ins for lucide-react-native, which ships ES modules that Jest does not transform. Each icon draws an empty View
 * whose testID is `icon-<Name>`, so a test can tell which icon (a check mark, an alert) is on screen.
 *
 *     jest.mock("lucide-react-native", () => require("./kitTestUtils").lucideStandIns());
 */
export function lucideStandIns() {
  return new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => <View testID={`icon-${String(name)}`} />) });
}

/** Renders inside the real ThemeProvider, set to light or dark the way a person would set it (Account > Appearance), and waits for the pick to load. */
export async function renderIn(scheme: "light" | "dark", ui: ReactElement) {
  await AsyncStorage.setItem("figbloom.themePref.v1", scheme);
  const view = render(<ThemeProvider>{ui}</ThemeProvider>);
  await act(async () => {});
  return view;
}
