import { StyleSheet } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { themes } from "../theme";
import { SearchableSelect } from "../ui/SearchableSelect";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

const OPTIONS = [
  { value: "a", label: "José Álvarez", hint: "Class 4B" },
  { value: "b", label: "Zoë Mwangi", hint: "Class 5A" },
  { value: "c", label: "Amina Otieno" },
];

type Props = Partial<React.ComponentProps<typeof SearchableSelect>>;
const field = (props: Props = {}) => <SearchableSelect label="Learner" options={OPTIONS} value={null} onChange={() => {}} {...props} />;
const trigger = () => screen.getByRole("combobox");
const openIt = () => fireEvent.press(trigger());
const search = (text: string) => fireEvent.changeText(screen.getByLabelText("Search"), text);

describe("SearchableSelect", () => {
  it("shows its label and, until something is chosen, the placeholder", () => {
    render(field({ placeholder: "Pick a learner" }));
    expect(screen.getByText("Learner")).toBeTruthy();
    expect(screen.getByText("Pick a learner")).toBeTruthy();
    expect(trigger().props.accessibilityLabel).toBe("Learner, Pick a learner");
  });

  it("shows the chosen option's label in the field, and a screen reader hears it", () => {
    render(field({ value: "b" }));
    expect(screen.getByText("Zoë Mwangi")).toBeTruthy();
    expect(trigger().props.accessibilityLabel).toBe("Learner, Zoë Mwangi");
  });

  it("opens a sheet with a search box and every option, and says it is expanded", () => {
    render(field());
    expect(screen.queryByLabelText("Search")).toBeNull();
    expect(trigger().props.accessibilityState).toMatchObject({ expanded: false });
    openIt();
    expect(screen.getByLabelText("Search")).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByText("Class 4B")).toBeTruthy();
    expect(screen.getByRole("combobox").props.accessibilityState).toMatchObject({ expanded: true });
  });

  it("reports the chosen option and closes", () => {
    const onChange = jest.fn();
    render(field({ onChange }));
    openIt();
    fireEvent.press(screen.getByText("Amina Otieno"));
    expect(onChange).toHaveBeenCalledWith("c");
    expect(screen.queryByLabelText("Search")).toBeNull();
  });

  it("marks the chosen row with a check mark and as checked", () => {
    render(field({ value: "b" }));
    openIt();
    expect(screen.getAllByTestId("icon-Check")).toHaveLength(1);
    expect(screen.getByRole("radio", { name: "Zoë Mwangi. Class 5A" }).props.accessibilityState).toMatchObject({ checked: true });
    expect(screen.getByRole("radio", { name: "Amina Otieno" }).props.accessibilityState).toMatchObject({ checked: false });
  });

  it("narrows the list as the person types, ignoring case and accents", () => {
    render(field());
    openIt();
    search("JOSE");
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    expect(screen.getByText("José Álvarez")).toBeTruthy();
    search("zoe");
    expect(screen.getByText("Zoë Mwangi")).toBeTruthy();
    expect(screen.queryByText("José Álvarez")).toBeNull();
  });

  it("also searches the hint", () => {
    render(field());
    openIt();
    search("5a");
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    expect(screen.getByText("Zoë Mwangi")).toBeTruthy();
  });

  it("says so when nothing matches, and announces it politely", () => {
    render(field({ emptyText: "No learner by that name." }));
    openIt();
    search("qqq");
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(screen.getByText("No learner by that name.").props.accessibilityLiveRegion).toBe("polite");
  });

  it("starts each opening with an empty search", () => {
    render(field());
    openIt();
    search("amina");
    fireEvent.press(screen.getByLabelText("Close"));
    openIt();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
  });

  it("closes without choosing from the close control", () => {
    const onChange = jest.fn();
    render(field({ onChange, value: "a" }));
    openIt();
    fireEvent.press(screen.getByLabelText("Close"));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Search")).toBeNull();
  });

  describe("clearing", () => {
    it("offers no clear button unless asked", () => {
      render(field({ value: "a" }));
      openIt();
      expect(screen.queryByText("No learner")).toBeNull();
      expect(screen.getAllByRole("button")).toHaveLength(1); // the close control only
    });

    it("offers it when asked and something is chosen, and clearing reports null and closes", () => {
      const onChange = jest.fn();
      render(field({ value: "a", clearLabel: "No learner", onChange }));
      openIt();
      fireEvent.press(screen.getByText("No learner"));
      expect(onChange).toHaveBeenCalledWith(null);
      expect(screen.queryByLabelText("Search")).toBeNull();
    });

    it("has nothing to clear while nothing is chosen", () => {
      render(field({ clearLabel: "No learner" }));
      openIt();
      expect(screen.queryByText("No learner")).toBeNull();
    });
  });

  it("does not open when disabled, and says so", () => {
    render(field({ disabled: true }));
    expect(trigger().props.accessibilityState).toMatchObject({ disabled: true });
    openIt();
    expect(screen.queryByLabelText("Search")).toBeNull();
  });

  it("shows an error with an icon, politely announced, in place of the hint", () => {
    render(field({ hint: "Who is this for?", error: "Choose a learner." }));
    expect(screen.getByText("Choose a learner.")).toBeTruthy();
    expect(screen.queryByText("Who is this for?")).toBeNull();
    expect(screen.getByTestId("icon-CircleAlert")).toBeTruthy();
    expect(StyleSheet.flatten(trigger().props.style)).toMatchObject({ borderColor: themes.light.t.status.warnInk, borderWidth: 2 });
  });

  it("shows the hint when there is no error", () => {
    render(field({ hint: "Who is this for?" }));
    expect(screen.getByText("Who is this for?")).toBeTruthy();
  });

  it.each(["light", "dark"] as const)("draws the field's text and edge from the theme in %s", async (scheme) => {
    const view = await renderIn(scheme, field({ value: "a" }));
    const t = themes[scheme].t;
    expect(StyleSheet.flatten(screen.getByText("José Álvarez").props.style).color).toBe(t.appSurface.ink);
    expect(StyleSheet.flatten(trigger().props.style)).toMatchObject({ borderColor: themes[scheme].fieldLine, backgroundColor: t.appSurface.card });
    await act(async () => { view.unmount(); });
  });
});
