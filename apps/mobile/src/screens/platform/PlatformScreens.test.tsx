import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import type { PlatformSession } from "../../lib/outsideSession";
import { PlatformAudit } from "./PlatformAudit";
import { PlatformInvoices, PlatformSubscriptions } from "./PlatformBilling";
import { PlatformHealth } from "./PlatformHealth";
import { PlatformIncidents } from "./PlatformIncidents";
import { PlatformOrganizations } from "./PlatformOrganizations";
import { PlatformTenants } from "./PlatformTenants";
import { PlatformUsage } from "./PlatformUsage";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), canGoBack: () => true }),
}));
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  onApi: jest.fn(() => true),
  fetchAllTenants: jest.fn(),
  fetchSchoolAdmins: jest.fn(),
  apiProvisionSchool: jest.fn(),
  apiFetchPlatformOrganizations: jest.fn(),
  apiFetchPlatformOrgSignups: jest.fn(),
  apiApprovePlatformOrgSignup: jest.fn(),
  apiRejectPlatformOrgSignup: jest.fn(),
  apiFetchPlatformOpsStatus: jest.fn(),
  apiFetchPlatformUsage: jest.fn(),
  fetchPlatformIncidents: jest.fn(),
  declarePlatformIncident: jest.fn(),
  resolvePlatformIncident: jest.fn(),
  apiFetchPlatformSubscriptions: jest.fn(),
  apiFetchPlatformInvoices: jest.fn(),
  apiMarkPlatformInvoicePaid: jest.fn(),
  fetchPlatformAudit: jest.fn(),
}));

const m = (fn: unknown) => fn as jest.Mock;
const session: PlatformSession = { role: "super_admin", accent: "#1B4D2E", profileId: "sa-1", fullName: "Platform Ops" };

describe("Platform console screens", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    m(shared.fetchAllTenants).mockResolvedValue([
      {
        id: "t-1",
        name: "Alliance High",
        slug: "alliance-high",
        plan: "standard",
        status: "active",
        country: "KE",
        county: "Kiambu",
        institution_type: "k12",
      },
    ]);
    m(shared.fetchSchoolAdmins).mockResolvedValue([
      { id: "ad-1", full_name: "Principal One", email: "principal@alliance.ac.ke", staff_title: "Principal" },
    ]);
    m(shared.apiProvisionSchool).mockResolvedValue({
      school: { tenantId: "t-new", organizationId: "org-new" },
      invitation: { id: "inv-1", role: "school_admin", expiresAt: "2027-01-01", delivery: "sent", token: null },
    });
    m(shared.apiFetchPlatformOrganizations).mockResolvedValue([
      { id: "org-1", name: "Kenya Schools Group", slug: "ksg", kind: "group_owner", status: "active", createdAt: "2026-01-01", schoolCount: 3 },
    ]);
    m(shared.apiFetchPlatformOrgSignups).mockResolvedValue([
      {
        id: "sig-1",
        name: "Rift Valley Academy Trust",
        kind: "group_owner",
        county: "Nakuru",
        contactPhone: null,
        adminFullName: "Jane Doe",
        adminEmail: "jane@rva.org",
        status: "pending_review",
        createdAt: "2026-12-01T10:00:00.000Z",
        verifiedAt: "2026-12-01T10:05:00.000Z",
        decidedAt: null,
        decidedByName: null,
        decisionReason: null,
        organizationId: null,
        organizationSlug: null,
      },
    ]);
    m(shared.apiApprovePlatformOrgSignup).mockResolvedValue({
      signup: {},
      organization: { id: "org-2", slug: "rift-valley-trust" },
      setup: { expiresAt: "2026-12-02", delivery: "sent", token: null },
    });
    m(shared.apiFetchPlatformOpsStatus).mockResolvedValue({
      generatedAt: "2026-12-11T12:00:00Z",
      workers: [{ worker: "notifications", lastSeenAgeSeconds: 12, lastSweepAgeSeconds: 15, lastCycleOutcome: "ok" }],
      queue: { queuedDue: 1, queuedFuture: 2, leased: 0, dead: 0, oldestDueLagSeconds: 5, retrying: 0 },
      reconciliation: { openCases: 2, escalatedOpen: 0, unassignedOpen: 1, oldestOpenAgeSeconds: 60 },
      unmatchedCallbacks: 0,
      unmatchedCases: { open: 0, escalatedOpen: 0, unassignedOpen: 0, oldestOpenAgeSeconds: null },
    });
    m(shared.apiFetchPlatformUsage).mockResolvedValue({
      items: [{ tenantId: "t-1", name: "Alliance High", slug: "alliance-high", status: "active", activeLearners: 420, activeStaff: 35, activeGuardianLinks: 390 }],
      totals: { schools: 1, activeLearners: 420, activeStaff: 35, activeGuardianLinks: 390 },
    });
    m(shared.fetchPlatformIncidents).mockResolvedValue([
      {
        id: "inc-1",
        severity: "SEV-2",
        title: "SMS gateway delay",
        summary: "Carrier queue backlog",
        affected_schools: 2,
        status: "investigating",
        opened_at: "2026-12-11T09:00:00Z",
        resolved_at: null,
        created_by: "sa-1",
      },
    ]);
    m(shared.declarePlatformIncident).mockResolvedValue(undefined);
    m(shared.resolvePlatformIncident).mockResolvedValue(undefined);
    m(shared.apiFetchPlatformSubscriptions).mockResolvedValue({
      items: [{ tenantId: "t-1", name: "Alliance High", slug: "alliance-high", plan: "standard", status: "active", priceCentsOverride: null, trialEndsAt: null, renewsOn: "2027-01-01", priceCents: 500000 }],
      pricing: [{ plan: "standard", priceCents: 500000, updatedAt: "2026-01-01" }],
    });
    m(shared.apiFetchPlatformInvoices).mockResolvedValue([
      { invoiceId: "inv-1", tenantId: "t-1", tenantName: "Alliance High", amountCents: 500000, dueDate: "2026-12-31", status: "due", paidAt: null, createdAt: "2026-12-01" },
    ]);
    m(shared.apiMarkPlatformInvoicePaid).mockResolvedValue(true);
    m(shared.fetchPlatformAudit).mockResolvedValue([
      { id: "ev-1", created_at: "2026-12-11T08:00:00Z", actor_label: "Platform Ops", event: "platform.school.provisioned", category: "platform", tenant_name: "Alliance High" },
    ]);
  });

  it("renders PlatformTenants and loads admins when a school is tapped", async () => {
    await renderIn("light", <PlatformTenants session={session} />);
    await act(async () => {});

    expect(screen.getByText("Alliance High")).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByText("Alliance High"));
    });
    expect(shared.fetchSchoolAdmins).toHaveBeenCalledWith("t-1");
    expect(screen.getByText("Principal One")).toBeTruthy();

    fireEvent.press(screen.getByText("Close"));
    fireEvent.press(screen.getByText("+ Onboard school"));
    fireEvent.changeText(screen.getByPlaceholderText("e.g. Karibu Girls High School"), "Karibu High");
    fireEvent.changeText(screen.getByPlaceholderText("principal@school.ac.ke"), "head@karibu.ac.ke");
    await act(async () => {
      fireEvent.press(screen.getByText("Provision school"));
    });
    expect(shared.apiProvisionSchool).toHaveBeenCalledWith({
      schoolName: "Karibu High",
      slug: "karibu-high",
      adminEmail: "head@karibu.ac.ke",
      adminName: undefined,
      organizationName: undefined,
    });
    expect(screen.getByText("School provisioned cleanly.")).toBeTruthy();
  });

  it("renders PlatformOrganizations and approves a pending sign-up", async () => {
    await renderIn("light", <PlatformOrganizations session={session} />);
    await act(async () => {});

    expect(screen.getByText("Kenya Schools Group")).toBeTruthy();
    fireEvent.press(screen.getByText("Sign-ups (1)"));
    expect(screen.getByText("Rift Valley Academy Trust")).toBeTruthy();

    fireEvent.press(screen.getByText("Rift Valley Academy Trust"));
    await act(async () => {
      fireEvent.press(screen.getByText("Approve"));
    });
    expect(shared.apiApprovePlatformOrgSignup).toHaveBeenCalledWith("sig-1", undefined);
  });

  it("renders PlatformHealth and PlatformUsage on API mode", async () => {
    await renderIn("light", <PlatformHealth session={session} />);
    await act(async () => {});
    expect(screen.getByText("notifications")).toBeTruthy();

    await renderIn("light", <PlatformUsage session={session} />);
    await act(async () => {});
    expect(screen.getByText("Alliance High")).toBeTruthy();
  });

  it("renders PlatformIncidents and declares/resolves incidents", async () => {
    await renderIn("light", <PlatformIncidents session={session} />);
    await act(async () => {});
    expect(screen.getByText("SMS gateway delay")).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByText("Mark resolved"));
    });
    expect(shared.resolvePlatformIncident).toHaveBeenCalledWith("inc-1");

    fireEvent.press(screen.getByText("Declare incident"));
    fireEvent.changeText(screen.getByPlaceholderText("Short incident headline"), "DB latency");
    fireEvent.changeText(screen.getByPlaceholderText("What is affected and current impact"), "Elevated query times");
    await act(async () => {
      fireEvent.press(screen.getByText("Declare"));
    });
    expect(shared.declarePlatformIncident).toHaveBeenCalledWith({
      severity: "SEV-2",
      title: "DB latency",
      summary: "Elevated query times",
      affected_schools: 1,
    });
  });

  it("renders PlatformSubscriptions, PlatformInvoices (mark paid) and PlatformAudit", async () => {
    await renderIn("light", <PlatformSubscriptions session={session} />);
    await act(async () => {});
    expect(screen.getByText("Alliance High")).toBeTruthy();

    await renderIn("light", <PlatformInvoices session={session} />);
    await act(async () => {});
    fireEvent.press(screen.getByText("Alliance High"));
    await act(async () => {
      fireEvent.press(screen.getByText("Mark paid"));
    });
    expect(shared.apiMarkPlatformInvoicePaid).toHaveBeenCalledWith("inv-1");

    await renderIn("light", <PlatformAudit session={session} />);
    await act(async () => {});
    expect(screen.getByText("platform.school.provisioned")).toBeTruthy();
  });
});
