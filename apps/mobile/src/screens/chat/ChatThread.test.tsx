import { screen } from "@testing-library/react-native";
import { CHAT_OVERSIGHT_NOTICE, initBackend } from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { ChatThread } from "./ChatThread";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../lib/pickFile", () => ({ ANY_FILE: ["*/*"], pickFile: jest.fn(), readPickedFile: jest.fn() }));
jest.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: jest.fn() }),
  useRoute: () => ({ params: { conversationId: "c1", otherId: "u2", name: "Mrs. Kamau", role: "parent", canReply: true } }),
}));
jest.mock("../../calls/CallProvider", () => ({
  useCalls: () => ({ call: jest.fn(), busy: false }),
}));
jest.mock("../../lib/chatUnread", () => ({ notifyChatRead: jest.fn() }));
jest.mock("../../lib/chatSession", () => ({
  useChatSession: () => ({ profileId: "u1", tenantId: "t1" }),
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchChatMessages: jest.fn(async () => []),
  markConversationRead: jest.fn(async () => {}),
  subscribeChatMessages: jest.fn(() => () => {}),
}));

beforeEach(() => initBackend({ kind: "supabase" }));
afterEach(() => initBackend({ kind: "supabase" }));

describe("ChatThread capability gates", () => {
  it("hides CallButtons, oversight banner, and attachment picker on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    await renderIn("light", <ChatThread tint="#1B4D3E" />);
    expect(await screen.findByText("Mrs. Kamau")).toBeTruthy();
    expect(screen.queryByLabelText("Call Mrs. Kamau")).toBeNull();
    expect(screen.queryByText(CHAT_OVERSIGHT_NOTICE)).toBeNull();
    expect(screen.queryByLabelText("Attach a file")).toBeNull();
  });

  it("shows CallButtons, oversight banner, and attachment picker on Supabase", async () => {
    await renderIn("light", <ChatThread tint="#1B4D3E" />);
    expect(await screen.findByText("Mrs. Kamau")).toBeTruthy();
    expect(screen.getByLabelText("Call Mrs. Kamau")).toBeTruthy();
    expect(screen.getByText(CHAT_OVERSIGHT_NOTICE)).toBeTruthy();
    expect(screen.getByLabelText("Attach a file")).toBeTruthy();
  });
});
