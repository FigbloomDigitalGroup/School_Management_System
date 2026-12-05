import { AccessibilityInfo, Modal, ScrollView, StyleSheet, Text } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { Sheet } from "../ui/Sheet";
import { useReducedMotion } from "../ui/useReducedMotion";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

const reduced = useReducedMotion as jest.Mock;

beforeEach(() => {
  reduced.mockReturnValue(false);
  jest.restoreAllMocks();
});

/** The backdrop is deliberately hidden from screen readers (the close control is the way out), so the test has to ask for hidden elements. */
const backdrop = () => screen.getByTestId("sheet-backdrop", { includeHiddenElements: true });

const open = (props: Partial<React.ComponentProps<typeof Sheet>> = {}) => {
  const onClose = jest.fn();
  const view = render(
    <Sheet visible title="Pick a class" onClose={onClose} {...props}>
      <Text>THE CONTENT</Text>
    </Sheet>,
  );
  return { onClose, ...view };
};

describe("Sheet", () => {
  it("draws nothing while it is closed, and the title and content when it is open", () => {
    const closed = render(<Sheet visible={false} title="Pick a class" onClose={() => {}}><Text>THE CONTENT</Text></Sheet>);
    expect(screen.queryByText("THE CONTENT")).toBeNull();
    closed.unmount();

    open();
    expect(screen.getByText("Pick a class")).toBeTruthy();
    expect(screen.getByText("THE CONTENT")).toBeTruthy();
  });

  it("shows a footer under the content", () => {
    open({ footer: <Text>THE FOOTER</Text> });
    expect(screen.getByText("THE FOOTER")).toBeTruthy();
  });

  it("closes from the close control, which a screen reader reads as 'Close'", () => {
    const { onClose } = open();
    fireEvent.press(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a tap on the backdrop", () => {
    const { onClose } = open();
    fireEvent.press(backdrop());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on the Android back button", () => {
    const { onClose } = open();
    fireEvent(screen.UNSAFE_getByType(Modal), "requestClose");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores the backdrop and the back button while it is busy, and dims the close control", () => {
    const { onClose } = open({ dismissable: false });
    fireEvent.press(backdrop());
    fireEvent(screen.UNSAFE_getByType(Modal), "requestClose");
    fireEvent.press(screen.getByLabelText("Close"));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Close").props.accessibilityState).toMatchObject({ disabled: true });
  });

  it("is a modal for a screen reader, its title is a heading, and the title is announced when it opens", () => {
    const announce = jest.spyOn(AccessibilityInfo, "announceForAccessibility").mockImplementation(() => {});
    open();
    expect(screen.getByText("Pick a class").props.accessibilityRole).toBe("header");
    expect(screen.UNSAFE_getByProps({ accessibilityViewIsModal: true })).toBeTruthy();
    fireEvent(screen.UNSAFE_getByType(Modal), "show");
    expect(announce).toHaveBeenCalledWith("Pick a class");
  });

  it("fades in normally, and appears at once under 'remove animations'", () => {
    open();
    expect(screen.UNSAFE_getByType(Modal).props.animationType).toBe("fade");
    screen.unmount();

    reduced.mockReturnValue(true);
    open();
    expect(screen.UNSAFE_getByType(Modal).props.animationType).toBe("none");
  });

  it("takes the content out of its own scroll view when the content is a list", () => {
    open({ scroll: false });
    expect(screen.UNSAFE_queryByType(ScrollView)).toBeNull();
    screen.unmount();
    open();
    expect(screen.UNSAFE_queryByType(ScrollView)).not.toBeNull();
  });

  it("is coloured from the theme: the title is ink on a card, in light and in dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const view = await renderIn(scheme, <Sheet visible title="Pick a class" onClose={() => {}}><Text>x</Text></Sheet>);
      expect(StyleSheet.flatten(screen.getByText("Pick a class").props.style).color).toBe(themes[scheme].t.appSurface.ink);
      await act(async () => { view.unmount(); });
    }
  });
});
