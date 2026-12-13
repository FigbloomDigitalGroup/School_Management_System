import { fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import type { TeacherSession } from "../../teacherNavigation";
import { TeacherBloom } from "./Bloom";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../lib/pickFile", () => ({ pickFile: jest.fn(), readPickedFile: jest.fn() }));
jest.mock("../../lib/bloomFiles", () => ({ BLOOM_FILE_TYPES: ["application/pdf"], readBloomAttachment: jest.fn() }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchAiStatus: jest.fn(),
  fetchAiChats: jest.fn(),
}));

const fetchAiStatus = shared.fetchAiStatus as unknown as jest.Mock;
const fetchAiChats = shared.fetchAiChats as unknown as jest.Mock;

const session: TeacherSession = {
  profileId: "u1", tenantId: "t1", fullName: "Teacher One", accent: "forest", country: "KE",
};

beforeEach(() => {
  initBackend({ kind: "supabase" });
  fetchAiStatus.mockResolvedValue({ aiEnabled: true, tutorEnabled: true, webSearchEnabled: true, monthlyTokens: 0, usedTokens: 0, usedSearches: 0 });
  fetchAiChats.mockResolvedValue([]);
});
afterEach(() => initBackend({ kind: "supabase" }));

describe("TeacherBloom capability gates", () => {
  it("hides web search switch and attachment button on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    await renderIn("light", <TeacherBloom session={session} />);
    fireEvent.press(await screen.findByText("New chat"));
    expect(await screen.findByLabelText("Your question")).toBeTruthy();
    expect(screen.queryByLabelText("Search the web")).toBeNull();
    expect(screen.queryByLabelText("Add a PDF, Word or text file for Bloom to read")).toBeNull();
  });

  it("shows web search switch and attachment button on Supabase", async () => {
    await renderIn("light", <TeacherBloom session={session} />);
    fireEvent.press(await screen.findByText("New chat"));
    expect(await screen.findByLabelText("Search the web")).toBeTruthy();
    expect(screen.getByLabelText("Add a PDF, Word or text file for Bloom to read")).toBeTruthy();
  });
});
