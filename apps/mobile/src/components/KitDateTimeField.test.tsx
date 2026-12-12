import { Platform, StyleSheet } from "react-native";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { DateTimeField } from "../ui/DateTimeField";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
// The native module does not exist under Jest. A stand-in with the same two exports: the Android dialog opener, which each test
// scripts, and the iOS picker, drawn as a plain view that carries its props.
jest.mock("@react-native-community/datetimepicker", () => {
  const { View } = jest.requireActual("react-native");
  const React = jest.requireActual("react");
  return {
    __esModule: true,
    default: (props: object) => React.createElement(View, { testID: "ios-picker", ...props }),
    DateTimePickerAndroid: { open: jest.fn(), dismiss: jest.fn() },
  };
});

const open = DateTimePickerAndroid.open as jest.Mock;
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const iso = (...p: Parameters<typeof local>) => local(...p).toISOString();

/** What the person does in the Android dialogs: the date they pick and the time they pick, or null to dismiss that dialog. */
function pickInDialogs(date: Date | null, time: Date | null) {
  open.mockImplementation((props: { mode: "date" | "time"; onChange: (e: { type: string }, d?: Date) => void }) => {
    const picked = props.mode === "date" ? date : time;
    if (picked) props.onChange({ type: "set" }, picked);
    else props.onChange({ type: "dismissed" });
  });
}

let os: jest.ReplaceProperty<string> | undefined;
beforeEach(() => {
  open.mockReset();
  os = jest.replaceProperty(Platform, "OS", "android");
});
afterEach(() => os?.restore());

type Props = Partial<React.ComponentProps<typeof DateTimeField>>;
const field = (props: Props = {}) => <DateTimeField label="Due" value={null} onChange={() => {}} {...props} />;
const tap = () => fireEvent.press(screen.getByRole("button", { name: /^Due,/ }));

describe("DateTimeField on Android", () => {
  it("shows a placeholder for the mode while there is no value", () => {
    render(field());
    expect(screen.getByText("Choose a date")).toBeTruthy();
    screen.unmount();
    render(field({ mode: "time" }));
    expect(screen.getByText("Choose a time")).toBeTruthy();
    screen.unmount();
    render(field({ mode: "datetime", placeholder: "When?" }));
    expect(screen.getByText("When?")).toBeTruthy();
  });

  it("shows the value as readable text, and a screen reader hears the same", () => {
    render(field({ mode: "datetime", value: iso(2026, 11, 9, 8, 30) }));
    expect(screen.getByText("Mon 9 Nov 2026, 08:30")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Due, Mon 9 Nov 2026, 08:30" })).toBeTruthy();
  });

  it("date mode: opens the date dialog on the value and reports the start of the picked day", async () => {
    pickInDialogs(local(2026, 11, 12, 14, 45), null);
    const onChange = jest.fn();
    render(field({ onChange, value: iso(2026, 11, 9, 8, 30) }));
    tap();
    await waitForCall(onChange);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toMatchObject({ mode: "date", is24Hour: true, value: local(2026, 11, 9, 8, 30) });
    expect(onChange).toHaveBeenCalledWith(iso(2026, 11, 12, 0, 0));
  });

  it("time mode: opens only the time dialog and keeps the day of the current value", async () => {
    pickInDialogs(null, local(2001, 1, 1, 17, 20));
    const onChange = jest.fn();
    render(field({ mode: "time", onChange, value: iso(2026, 11, 9, 8, 0) }));
    tap();
    await waitForCall(onChange);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toMatchObject({ mode: "time" });
    expect(onChange).toHaveBeenCalledWith(iso(2026, 11, 9, 17, 20));
  });

  it("datetime mode: the date dialog, then the time dialog, then one value", async () => {
    pickInDialogs(local(2026, 12, 24, 3, 3), local(2001, 1, 1, 9, 15));
    const onChange = jest.fn();
    render(field({ mode: "datetime", onChange }));
    tap();
    await waitForCall(onChange);
    expect(open.mock.calls.map((c) => c[0].mode)).toEqual(["date", "time"]);
    expect(onChange).toHaveBeenCalledWith(iso(2026, 12, 24, 9, 15));
  });

  it("changes nothing when the date dialog is dismissed, and does not go on to ask for a time", async () => {
    pickInDialogs(null, local(2001, 1, 1, 9, 15));
    const onChange = jest.fn();
    render(field({ mode: "datetime", onChange }));
    tap();
    await act(async () => {});
    expect(open).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("changes nothing when the time dialog is dismissed", async () => {
    pickInDialogs(local(2026, 12, 24), null);
    const onChange = jest.fn();
    render(field({ mode: "datetime", onChange }));
    tap();
    await act(async () => {});
    expect(open).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("hands the calendar the earliest and latest day", async () => {
    pickInDialogs(local(2026, 11, 12), null);
    const onChange = jest.fn();
    render(field({ onChange, min: iso(2026, 11, 10), max: iso(2026, 11, 20), value: iso(2026, 11, 12) }));
    tap();
    await waitForCall(onChange);
    expect(open.mock.calls[0][0]).toMatchObject({ minimumDate: local(2026, 11, 10), maximumDate: local(2026, 11, 20) });
  });

  it("moves a time picked before the minimum up to it", async () => {
    pickInDialogs(local(2026, 11, 9), local(2001, 1, 1, 9, 0));
    const onChange = jest.fn();
    render(field({ mode: "datetime", onChange, min: iso(2026, 11, 9, 10, 0) }));
    tap();
    await waitForCall(onChange);
    expect(onChange).toHaveBeenCalledWith(iso(2026, 11, 9, 10, 0));
  });

  it("does not open a second dialog while one is up", async () => {
    open.mockImplementation(() => {}); // never answers
    render(field());
    tap();
    tap();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("does not open when disabled, and says so", () => {
    render(field({ disabled: true }));
    expect(screen.getByRole("button", { name: /^Due,/ }).props.accessibilityState).toMatchObject({ disabled: true });
    tap();
    expect(open).not.toHaveBeenCalled();
  });

  describe("clearing", () => {
    it("has no clear control unless asked, or while there is no value", () => {
      render(field({ value: iso(2026, 11, 9) }));
      expect(screen.queryByLabelText("Clear Due")).toBeNull();
      screen.unmount();
      render(field({ clearable: true }));
      expect(screen.queryByLabelText("Clear Due")).toBeNull();
    });

    it("clears to null without opening a dialog", () => {
      const onChange = jest.fn();
      render(field({ clearable: true, onChange, value: iso(2026, 11, 9) }));
      fireEvent.press(screen.getByLabelText("Clear Due"));
      expect(onChange).toHaveBeenCalledWith(null);
      expect(open).not.toHaveBeenCalled();
    });
  });

  it("shows an error with an icon, politely announced, in place of the hint", () => {
    render(field({ hint: "When is it handed in?", error: "Choose a date." }));
    expect(screen.getByText("Choose a date.")).toBeTruthy();
    expect(screen.queryByText("When is it handed in?")).toBeNull();
    expect(screen.getByTestId("icon-CircleAlert")).toBeTruthy();
  });

  it("shows the hint when there is no error", () => {
    render(field({ hint: "When is it handed in?" }));
    expect(screen.getByText("When is it handed in?")).toBeTruthy();
  });

  it.each(["light", "dark"] as const)("draws the text and edge from the theme in %s", async (scheme) => {
    const view = await renderIn(scheme, field({ value: iso(2026, 11, 9) }));
    const t = themes[scheme];
    expect(StyleSheet.flatten(screen.getByText("Mon 9 Nov 2026").props.style).color).toBe(t.t.appSurface.ink);
    expect(StyleSheet.flatten(screen.getByText("Due").props.style).color).toBe(t.t.appSurface.ink);
    await act(async () => { view.unmount(); });
  });
});

describe("DateTimeField on iOS", () => {
  beforeEach(() => {
    os?.restore();
    os = jest.replaceProperty(Platform, "OS", "ios");
  });

  it("opens the system picker in a sheet instead of a dialog, and commits on Done", () => {
    const onChange = jest.fn();
    render(field({ mode: "datetime", onChange, value: iso(2026, 11, 9, 8, 30) }));
    tap();
    expect(open).not.toHaveBeenCalled();
    const picker = screen.UNSAFE_getByType(DateTimePicker);
    expect(picker.props).toMatchObject({ mode: "datetime", value: local(2026, 11, 9, 8, 30), themeVariant: "light" });
    act(() => { picker.props.onChange({ type: "set" }, local(2026, 11, 20, 16, 0)); });
    fireEvent.press(screen.getByRole("button", { name: "Done" }));
    expect(onChange).toHaveBeenCalledWith(iso(2026, 11, 20, 16, 0));
    expect(screen.UNSAFE_queryByType(DateTimePicker)).toBeNull();
  });

  it("changes nothing when the sheet is closed without Done", () => {
    const onChange = jest.fn();
    render(field({ onChange }));
    tap();
    fireEvent.press(screen.getByLabelText("Close"));
    expect(onChange).not.toHaveBeenCalled();
  });
});

/** The Android flow is a chain of promises; let it run to the end. */
async function waitForCall(fn: jest.Mock) {
  for (let i = 0; i < 20 && fn.mock.calls.length === 0; i++) await act(async () => {});
}
