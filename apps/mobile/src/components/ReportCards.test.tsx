import { fireEvent, render, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { ThemeProvider } from "../ui/ThemeContext";
import { ReportCards } from "./ReportCards";

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));
jest.mock("../lib/reportCardFile", () => ({ openReportCardPdf: jest.fn(), pdfErrorMessage: () => "err" }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiFetchChildReportCards: jest.fn(),
  fetchMyReportCards: jest.fn(),
  fetchDocumentSignatures: jest.fn(async () => []),
}));

const apiFetchChildReportCards = shared.apiFetchChildReportCards as unknown as jest.Mock;
const fetchMyReportCards = shared.fetchMyReportCards as unknown as jest.Mock;

beforeEach(() => {
  initBackend({ kind: "supabase" });
  apiFetchChildReportCards.mockReset();
  fetchMyReportCards.mockReset();
});
afterEach(() => initBackend({ kind: "supabase" }));

describe("ReportCards", () => {
  it("renders summary report cards from apiFetchChildReportCards on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    apiFetchChildReportCards.mockResolvedValue([{
      id: "rc-1",
      termLabel: "Term 2 2026",
      className: "Grade 6 East",
      publishedAt: "2026-11-15T10:00:00Z",
      method: "average",
      gradingSchemeName: "KCBE",
      summary: { sum: 420, count: 5, average: 84, grade: "EE" },
      cbe: [{ title: "Mathematics", levelCode: "EE", points: 4, feedback: "Strong problem solving" }],
      competencies: [{ kind: "value", item: "Respect", levelCode: "ME" }],
    }]);

    render(<ThemeProvider><ReportCards studentId="c1" tint="#1B4D3E" /></ThemeProvider>);
    expect(await screen.findByText("Term 2 2026")).toBeTruthy();
    fireEvent.press(screen.getByText("Open"));
    expect(screen.getByText(/Mathematics/)).toBeTruthy();
    expect(screen.getByText(/Respect: ME/)).toBeTruthy();
    expect(fetchMyReportCards).not.toHaveBeenCalled();
  });
});
