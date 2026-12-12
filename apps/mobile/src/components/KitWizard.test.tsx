import { useState } from "react";
import { StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { Field } from "../ui/Field";
import { Wizard, type WizardStep } from "../ui/Wizard";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

/** A parent that owns the entered data, as the Wizard asks of it. */
function Harness({ onFinish, requireName = true }: { onFinish: () => void | Promise<void>; requireName?: boolean }) {
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const steps: WizardStep[] = [
    { key: "who", title: "Who is it for?", canContinue: !requireName || name.trim().length > 0, content: <Field label="Name" value={name} onChangeText={setName} /> },
    { key: "what", title: "What is it?", content: <Field label="Note" value={note} onChangeText={setNote} /> },
    { key: "check", title: "Check and send", canContinue: note.length > 0, content: null },
  ];
  return <Wizard steps={steps} onFinish={onFinish} finishLabel="Send" />;
}

const next = () => fireEvent.press(screen.getByRole("button", { name: "Next" }));
const back = () => fireEvent.press(screen.getByRole("button", { name: "Back" }));
const type = (label: string, text: string) => fireEvent.changeText(screen.getByLabelText(label), text);

describe("Wizard", () => {
  it("starts on the first step: its count, heading and content, and Next but no Back", () => {
    render(<Harness onFinish={() => {}} />);
    expect(screen.getByText("Step 1 of 3")).toBeTruthy();
    expect(screen.getByText("Who is it for?")).toBeTruthy();
    expect(screen.getByLabelText("Name")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("keeps Next off until the step can continue, and then lets it through", () => {
    render(<Harness onFinish={() => {}} />);
    expect(screen.getByRole("button", { name: "Next" }).props.accessibilityState).toMatchObject({ disabled: true });
    next();
    expect(screen.getByText("Step 1 of 3")).toBeTruthy();
    type("Name", "Amina");
    expect(screen.getByRole("button", { name: "Next" }).props.accessibilityState).toMatchObject({ disabled: false });
    next();
    expect(screen.getByText("Step 2 of 3")).toBeTruthy();
    expect(screen.getByText("What is it?")).toBeTruthy();
  });

  it("goes back without losing what was entered", () => {
    render(<Harness onFinish={() => {}} />);
    type("Name", "Amina");
    next();
    type("Note", "Bring a ruler");
    back();
    expect(screen.getByText("Step 1 of 3")).toBeTruthy();
    expect(screen.getByLabelText("Name").props.value).toBe("Amina");
    next();
    expect(screen.getByLabelText("Note").props.value).toBe("Bring a ruler");
  });

  it("is a progress bar for a screen reader, with the step as its value", () => {
    render(<Harness onFinish={() => {}} requireName={false} />);
    next();
    const bar = screen.getByRole("progressbar");
    expect(bar.props.accessibilityValue).toMatchObject({ min: 1, max: 3, now: 2, text: "Step 2 of 3" });
    expect(bar.props.accessibilityLabel).toBe("Step 2 of 3, What is it?");
    expect(screen.getByText("Step 2 of 3").props.accessibilityLiveRegion).toBe("polite");
    expect(screen.getByText("What is it?").props.accessibilityRole).toBe("header");
  });

  it("shows the steps still to come as hollow, thinner segments, not just a paler colour", () => {
    render(<Harness onFinish={() => {}} />);
    const segments = (screen.getByRole("progressbar").props.children as { props: { style: StyleProp<ViewStyle> } }[]).map((c) => StyleSheet.flatten(c.props.style));
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({ height: 10, backgroundColor: themes.light.t.appSurface.ink });
    expect(segments[1]).toMatchObject({ height: 6, backgroundColor: "transparent" });
  });

  it("offers the finish label instead of Next on the last step, and finishes from it", async () => {
    const onFinish = jest.fn();
    render(<Harness onFinish={onFinish} requireName={false} />);
    next();
    type("Note", "x");
    next();
    expect(screen.getByText("Step 3 of 3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Send" })); });
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it("keeps the finish button off on the last step until that step can continue", () => {
    const onFinish = jest.fn();
    const steps: WizardStep[] = [
      { key: "a", title: "One", content: null },
      { key: "b", title: "Two", content: null, canContinue: false },
    ];
    render(<Wizard steps={steps} onFinish={onFinish} />);
    next();
    const finish = screen.getByRole("button", { name: "Finish" });
    expect(finish.props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(finish);
    expect(onFinish).not.toHaveBeenCalled();
  });

  it("shows progress while an async finish runs, and nothing else works until it settles", async () => {
    let done!: () => void;
    const onFinish = jest.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    render(<Harness onFinish={onFinish} requireName={false} />);
    next();
    type("Note", "x");
    next();
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Send" })); });
    const send = screen.getByRole("button", { name: "Send" });
    expect(send.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    expect(screen.getByRole("button", { name: "Back" }).props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(send);
    expect(onFinish).toHaveBeenCalledTimes(1);
    await act(async () => { done(); });
    expect(screen.getByRole("button", { name: "Send" }).props.accessibilityState).toMatchObject({ busy: false });
  });

  it("stops the progress when onFinish fails, so the person can try again", async () => {
    const onFinish = jest.fn(() => Promise.reject(new Error("no network")));
    render(<Harness onFinish={onFinish} requireName={false} />);
    next();
    type("Note", "x");
    next();
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Send" })); });
    expect(screen.getByRole("button", { name: "Send" }).props.accessibilityState).toMatchObject({ busy: false, disabled: false });
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Send" })); });
    expect(onFinish).toHaveBeenCalledTimes(2);
  });

  it("draws nothing when it has no steps, and pulls itself back when steps are taken away", () => {
    const view = render(<Wizard steps={[]} onFinish={() => {}} />);
    expect(view.toJSON()).toBeNull();
    view.unmount();

    const three: WizardStep[] = ["a", "b", "c"].map((k) => ({ key: k, title: `Title ${k}`, content: null }));
    const wizard = render(<Wizard steps={three} onFinish={() => {}} />);
    next();
    next();
    expect(screen.getByText("Step 3 of 3")).toBeTruthy();
    wizard.rerender(<Wizard steps={three.slice(0, 2)} onFinish={() => {}} />);
    expect(screen.getByText("Step 2 of 2")).toBeTruthy();
  });

  it.each(["light", "dark"] as const)("draws the heading in ink and the count quieter in %s", async (scheme) => {
    const view = await renderIn(scheme, <Harness onFinish={() => {}} />);
    const t = themes[scheme].t.appSurface;
    expect(StyleSheet.flatten(screen.getByText("Who is it for?").props.style).color).toBe(t.ink);
    expect(StyleSheet.flatten(screen.getByText("Step 1 of 3").props.style).color).toBe(t.inkMuted);
    await act(async () => { view.unmount(); });
  });
});
