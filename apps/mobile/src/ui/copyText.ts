import { Clipboard } from "react-native";

/**
 * Puts text on the clipboard. This is the one place the phone does it, so that when the project adds
 * `@react-native-clipboard/clipboard` (React Native's own Clipboard still works in 0.81 but is deprecated and will be removed) it
 * changes here and nowhere else. It is for the two-step setup key, link and recovery codes: nothing is logged, and the text
 * is not kept anywhere by this function.
 */
export function copyText(text: string): void {
  Clipboard.setString(text);
}
