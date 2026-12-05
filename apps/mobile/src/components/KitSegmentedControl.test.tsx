import { StyleSheet } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { SegmentedControl } from "../ui/SegmentedControl";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

const OPTIONS = [
  { value: "present", label: "Present" },
  { value: "late", label: "Late" },
  { value: "absent", label: "Absent" },
] as const;

type Props = Partial<React.ComponentProps<typeof SegmentedControl<"present" | "late" | "absent">>>;
const control = (props: Props = {}) => <SegmentedControl label="Attendance" options={OPTIONS} value="late" onChange={() => {}} {...props} />;

describe("SegmentedControl", () => {
  it("is a radio group named for a screen reader, with one radio per option", () => {
    render(control());
    // The group itself is not a screen-reader stop (that would swallow the radios inside it), so it is found by its props, not by role.
    expect(screen.UNSAFE_getByProps({ accessibilityRole: "radiogroup" }).props.accessibilityLabel).toBe("Attendance");
    expect(screen.getAllByRole("radio")).toHaveLength(3);
  });

  it("says which one is chosen, and puts a check mark on that one only", () => {
    render(control());
    expect(screen.getByRole("radio", { name: "Late" }).props.accessibilityState).toMatchObject({ checked: true });
    expect(screen.getByRole("radio", { name: "Present" }).props.accessibilityState).toMatchObject({ checked: false });
    expect(screen.getAllByTestId("icon-Check")).toHaveLength(1);
  });

  it("shows no check mark and no radio as chosen when nothing is chosen yet", () => {
    render(control({ value: null }));
    expect(screen.queryByTestId("icon-Check")).toBeNull();
    expect(screen.getAllByRole("radio").every((r) => r.props.accessibilityState.checked === false)).toBe(true);
  });

  it("reports the option that was tapped, but not a tap on the one already chosen", () => {
    const onChange = jest.fn();
    render(control({ onChange }));
    fireEvent.press(screen.getByRole("radio", { name: "Absent" }));
    expect(onChange).toHaveBeenCalledWith("absent");
    fireEvent.press(screen.getByRole("radio", { name: "Late" }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("ignores a disabled option and says it is disabled", () => {
    const onChange = jest.fn();
    render(control({ onChange, options: [OPTIONS[0], { ...OPTIONS[1], disabled: true }, OPTIONS[2]], value: "present" }));
    const late = screen.getByRole("radio", { name: "Late" });
    expect(late.props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(late);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ignores everything when the whole control is disabled", () => {
    const onChange = jest.fn();
    render(control({ onChange, disabled: true }));
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.props.accessibilityState).toMatchObject({ disabled: true });
      fireEvent.press(radio);
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it("makes every segment at least 44dp tall", () => {
    render(control());
    for (const radio of screen.getAllByRole("radio")) {
      expect(StyleSheet.flatten(radio.props.style).minHeight).toBeGreaterThanOrEqual(44);
    }
  });

  it("warns, in development, about a control with fewer than two or more than four options", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    render(control({ options: [OPTIONS[0]] }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("has 1 options"));
    warn.mockRestore();
  });

  it.each(["light", "dark"] as const)("draws the chosen segment's edge and label in ink in %s, and the others quieter", async (scheme) => {
    const view = await renderIn(scheme, control());
    const palette = themes[scheme].t.appSurface;
    expect(StyleSheet.flatten(screen.getByRole("radio", { name: "Late" }).props.style)).toMatchObject({ borderColor: palette.ink, backgroundColor: palette.card });
    expect(StyleSheet.flatten(screen.getByText("Late").props.style).color).toBe(palette.ink);
    expect(StyleSheet.flatten(screen.getByText("Absent").props.style).color).toBe(palette.inkMuted);
    await act(async () => { view.unmount(); });
  });
});
