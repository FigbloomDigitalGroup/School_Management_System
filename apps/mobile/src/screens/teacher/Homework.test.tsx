import { Platform } from "react-native";
import { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { TeacherHomework } from "./Homework";
import type { TeacherSession } from "../../teacherNavigation";

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_t, name) => (name === "__esModule" ? false : () => null) }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => false }) }));
jest.mock("@react-native-community/datetimepicker", () => {
  const { View } = jest.requireActual("react-native");
  const React = jest.requireActual("react");
  return {
    __esModule: true,
    default: (props: object) => React.createElement(View, { testID: "ios-picker", ...props }),
    DateTimePickerAndroid: { open: jest.fn(), dismiss: jest.fn() },
  };
});
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchTeacherClasses: jest.fn(),
  fetchTeacherSubjectsForClass: jest.fn(),
  fetchMyHomework: jest.fn(),
  fetchClassSizes: jest.fn(),
  fetchAttachments: jest.fn(),
  createHomework: jest.fn(),
  notifyHomeworkParents: jest.fn(),
}));

const mocked = (fn: unknown) => fn as jest.Mock;
const openPicker = DateTimePickerAndroid.open as jest.Mock;
const api = {
  fetchTeacherClasses: mocked(shared.fetchTeacherClasses),
  fetchTeacherSubjectsForClass: mocked(shared.fetchTeacherSubjectsForClass),
  fetchMyHomework: mocked(shared.fetchMyHomework),
  fetchClassSizes: mocked(shared.fetchClassSizes),
  fetchAttachments: mocked(shared.fetchAttachments),
  createHomework: mocked(shared.createHomework),
  notifyHomeworkParents: mocked(shared.notifyHomeworkParents),
};
const session: TeacherSession = { profileId: "t-1", tenantId: "s-1", fullName: "Teacher Two", accent: "forest", country: "KE", timezone: "Africa/Nairobi" };

let os: jest.ReplaceProperty<string> | undefined;
beforeEach(() => {
  os = jest.replaceProperty(Platform, "OS", "android");
  openPicker.mockReset();
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] }).setSystemTime(new Date("2026-10-25T10:30:00"));
  api.fetchTeacherClasses.mockResolvedValue([{ id: "c-1", name: "Form 2 West", level: "secondary", form_level: 2 }]);
  api.fetchTeacherSubjectsForClass.mockResolvedValue([{ id: "sub-1", name: "Chemistry" }]);
  api.fetchMyHomework.mockResolvedValue([]);
  api.fetchClassSizes.mockResolvedValue({});
  api.fetchAttachments.mockResolvedValue(new Map());
  api.createHomework.mockReset().mockResolvedValue(undefined);
  api.notifyHomeworkParents.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  jest.useRealTimers();
  os?.restore();
});

async function load() {
  const view = render(<TeacherHomework session={session} />);
  await screen.findByText("Chemistry");
  await act(async () => {});
  return view;
}

async function openForm() {
  await load();
  fireEvent.changeText(screen.getByLabelText("Title"), "Exercise 4.2, page 61");
}

function pickDate(picked: Date) {
  openPicker.mockImplementationOnce((props: { onChange: (e: { type: string }, d?: Date) => void }) => {
    props.onChange({ type: "set" }, picked);
  });
  fireEvent.press(screen.getByRole("button", { name: /^Due date,/ }));
}

const press = () => fireEvent.press(screen.getByText("Set homework"));

describe("the Due date picker of the teacher's Homework screen", () => {
  it("shows Choose a date until picked, then picks natively and saves YYYY-MM-DD", async () => {
    await openForm();
    expect(screen.getByText("Choose a date")).toBeTruthy();
    await act(async () => {
      pickDate(new Date(2026, 9, 31));
    });
    expect(screen.getByText("Sat 31 Oct 2026")).toBeTruthy();
    press();
    await waitFor(() => expect(api.createHomework).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(api.createHomework.mock.calls[0]![2]).toMatchObject({
      classId: "c-1", subjectId: "sub-1", dueOn: "2026-10-31", title: "Exercise 4.2, page 61",
    });
    expect(screen.queryByText("Pick a due date.")).toBeNull();
  });

  it("checks the title first, then asks for a due date under the picker when empty", async () => {
    await openForm();
    fireEvent.changeText(screen.getByLabelText("Title"), "");
    press();
    expect(await screen.findByText("Give the homework a title, e.g. Exercise 4.2, page 61.")).toBeTruthy();

    fireEvent.changeText(screen.getByLabelText("Title"), "Exercise 4.2");
    press();
    expect(await screen.findByText("Pick a due date.")).toBeTruthy();
    expect(api.createHomework).not.toHaveBeenCalled();
  });
});
