import { act, fireEvent, screen } from "@testing-library/react-native";
import { ConsoleSwitchProvider, type Console } from "../lib/consoleSwitch";
import { ConsoleSwitcher } from "./ConsoleSwitcher";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));

async function show(current: Console, consoles: Console[], switchTo = jest.fn()) {
  const view = await renderIn("light", (
    <ConsoleSwitchProvider value={{ current, consoles, canSwitch: consoles.length > 1, switchTo }}>
      <ConsoleSwitcher />
    </ConsoleSwitchProvider>
  ));
  return { switchTo, ...view };
}

const press = async (element: Parameters<typeof fireEvent.press>[0]) => { await act(async () => { fireEvent.press(element); }); };

describe("ConsoleSwitcher", () => {
  it("draws nothing for a person with one console", async () => {
    await show("org", ["org"]);
    expect(screen.queryByText("Switch console")).toBeNull();
  });

  it("keeps the sheet shut until the button is pressed, then lists every console the person holds", async () => {
    await show("admin", ["admin", "staff"]);
    expect(screen.queryByText("School admin")).toBeNull();
    await press(screen.getByText("Switch console"));
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByText("School admin")).toBeTruthy();
    expect(screen.getByText("Staff")).toBeTruthy();
  });

  it("marks the console on screen with a check mark and the word Current, and says so as the chosen radio", async () => {
    await show("staff", ["admin", "staff"]);
    await press(screen.getByText("Switch console"));
    expect(screen.getByRole("radio", { name: "Staff, current console" }).props.accessibilityState).toMatchObject({ checked: true });
    expect(screen.getByRole("radio", { name: "School admin" }).props.accessibilityState).toMatchObject({ checked: false });
    expect(screen.getAllByText("Current")).toHaveLength(1);
    expect(screen.getAllByTestId("icon-Check")).toHaveLength(1);
  });

  it("switches to the console that was chosen and closes the sheet", async () => {
    const { switchTo } = await show("admin", ["admin", "staff"]);
    await press(screen.getByText("Switch console"));
    await press(screen.getByRole("radio", { name: "Staff" }));
    expect(switchTo).toHaveBeenCalledTimes(1);
    expect(switchTo).toHaveBeenCalledWith("staff");
    expect(screen.queryByRole("radio", { name: "Staff" })).toBeNull();
  });

  it("only closes when the console already on screen is chosen", async () => {
    const { switchTo } = await show("admin", ["admin", "staff"]);
    await press(screen.getByText("Switch console"));
    await press(screen.getByRole("radio", { name: "School admin, current console" }));
    expect(switchTo).not.toHaveBeenCalled();
    expect(screen.queryByRole("radio", { name: "School admin, current console" })).toBeNull();
  });

  it("closes from its own close control without switching", async () => {
    const { switchTo } = await show("own", ["own", "admin"]);
    await press(screen.getByText("Switch console"));
    await press(screen.getByLabelText("Close"));
    expect(switchTo).not.toHaveBeenCalled();
    expect(screen.queryByRole("radio", { name: "Teacher, current console" })).toBeNull();
  });
});
