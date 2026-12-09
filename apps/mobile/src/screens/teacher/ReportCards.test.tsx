import { act, render, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import type { StoredReportCard } from "@figbloom/shared";
import type { TeacherSession } from "../../teacherNavigation";
import { ThemeProvider } from "../../ui/ThemeContext";
import { TeacherReportCards } from "./ReportCards";

// A class teacher's report cards: read them, and (where the build can sign) sign them.

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn() }) }));
jest.mock("../../lib/useMyName", () => ({ useMyName: () => "Mary Wanjiku" }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchReportCardSetup: jest.fn(),
  fetchClassReportCards: jest.fn(),
  fetchDocumentSignatures: jest.fn(),
  reportCardsCapabilities: jest.fn(),
}));

const fetchReportCardSetup = shared.fetchReportCardSetup as unknown as jest.Mock;
const fetchClassReportCards = shared.fetchClassReportCards as unknown as jest.Mock;
const fetchDocumentSignatures = shared.fetchDocumentSignatures as unknown as jest.Mock;
const reportCardsCapabilities = shared.reportCardsCapabilities as unknown as jest.Mock;

const session: TeacherSession = { profileId: "t1", tenantId: "school-1", fullName: "Mary Wanjiku", accent: "#7A1F2B", country: "KE" };

const card = (id: string, name: string) => ({
  id, data: { learner: { name }, summary: { mean: 71, grade: "B" } }, publishedAt: null, teacherComment: "Steady work.",
}) as unknown as StoredReportCard;

beforeEach(() => {
  fetchReportCardSetup.mockReset().mockResolvedValue({
    terms: [{ id: "term-1", name: "Term 2, 2026", isCurrent: true }],
    classes: [{ id: "c1", name: "Form 2 East", level: "secondary" }],
  });
  fetchClassReportCards.mockReset().mockResolvedValue([card("rc1", "Amina Otieno"), card("rc2", "Brian Kamau")]);
  fetchDocumentSignatures.mockReset().mockResolvedValue([]);
  reportCardsCapabilities.mockReset().mockReturnValue({ signatures: true });
});

async function open() {
  render(<ThemeProvider><TeacherReportCards session={session} /></ThemeProvider>);
  await screen.findByText("Report cards");
  await act(async () => { await new Promise<void>((resolve) => setTimeout(() => resolve(), 0)); });
  return screen.findByText("Amina Otieno");
}

describe("TeacherReportCards", () => {
  it("where signing exists: counts the cards signed, offers to sign the rest and labels each card", async () => {
    await open();
    expect(screen.getByText("0 of 2 signed by you")).toBeTruthy();
    expect(screen.getByText("Sign 2 report cards")).toBeTruthy();
    expect(screen.getAllByText("Not signed")).toHaveLength(2);
    expect(screen.getByText("Read and sign your class's cards")).toBeTruthy();
  });

  it("where signing is not on the build (the API): lists the cards to read, with no count, no Sign button and no signed labels", async () => {
    reportCardsCapabilities.mockReturnValue({ signatures: false });
    await open();
    expect(screen.getByText("Brian Kamau")).toBeTruthy();
    expect(screen.queryByText(/signed by you/)).toBeNull();
    expect(screen.queryByText(/^Sign \d+ report card/)).toBeNull();
    expect(screen.queryByText("Not signed")).toBeNull();
    expect(screen.getByText("Read your class's cards")).toBeTruthy();
  });
});
