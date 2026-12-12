import { Modal, StyleSheet } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { ConfirmSheet } from "../ui/ConfirmSheet";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

type Props = Partial<React.ComponentProps<typeof ConfirmSheet>>;
const sheet = (props: Props = {}) => (
  <ConfirmSheet visible title="Delete this homework?" body="Parents will no longer see it. This cannot be undone." onConfirm={() => {}} onCancel={() => {}} {...props} />
);
const open = (props: Props = {}) => {
  const onConfirm = jest.fn();
  const onCancel = jest.fn();
  render(sheet({ onConfirm, onCancel, ...props }));
  return { onConfirm, onCancel };
};
const backdrop = () => screen.getByTestId("sheet-backdrop", { includeHiddenElements: true });

describe("ConfirmSheet", () => {
  it("asks the question in words: title, body, and the two buttons", () => {
    open();
    expect(screen.getByText("Delete this homework?")).toBeTruthy();
    expect(screen.getByText("Parents will no longer see it. This cannot be undone.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("is not on screen while it is closed", () => {
    open({ visible: false });
    expect(screen.queryByText("Delete this homework?")).toBeNull();
  });

  it("confirms from the confirm button, and only that", () => {
    const { onConfirm, onCancel } = open({ confirmLabel: "Delete" });
    fireEvent.press(screen.getByRole("button", { name: "Delete" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels from the cancel button, the backdrop, the back button and the close control", () => {
    const { onConfirm, onCancel } = open({ cancelLabel: "Keep it" });
    fireEvent.press(screen.getByRole("button", { name: "Keep it" }));
    fireEvent.press(backdrop());
    fireEvent(screen.UNSAFE_getByType(Modal), "requestClose");
    fireEvent.press(screen.getByLabelText("Close"));
    expect(onCancel).toHaveBeenCalledTimes(4);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("while loading, switches both buttons off, keeps the confirm label, and will not be dismissed", () => {
    const { onConfirm, onCancel } = open({ loading: true, confirmLabel: "Delete" });
    const confirm = screen.getByRole("button", { name: "Delete" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(confirm.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    expect(cancel.props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(confirm);
    fireEvent.press(cancel);
    fireEvent.press(backdrop());
    fireEvent(screen.UNSAFE_getByType(Modal), "requestClose");
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("keeps the same label under the spinner for the default tone too", () => {
    open({ loading: true });
    expect(screen.getByText("Confirm")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" }).props.accessibilityState).toMatchObject({ busy: true });
  });

  it.each(["light", "dark"] as const)("a destructive confirm is drawn from the bad status tokens in %s", async (scheme) => {
    const view = await renderIn(scheme, sheet({ tone: "destructive", confirmLabel: "Delete" }));
    const bad = themes[scheme].t.status;
    const button = screen.getByRole("button", { name: "Delete" });
    expect(StyleSheet.flatten(button.props.style)).toMatchObject({ backgroundColor: bad.badBg, borderColor: bad.badInk });
    expect(StyleSheet.flatten(screen.getByText("Delete").props.style).color).toBe(bad.badInk);
    await act(async () => { view.unmount(); });
  });

  it("a destructive confirm that is loading keeps its label and is off", () => {
    open({ tone: "destructive", confirmLabel: "Delete", loading: true });
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" }).props.accessibilityState).toMatchObject({ disabled: true, busy: true });
  });
});
