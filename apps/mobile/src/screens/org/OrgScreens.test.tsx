import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import type { OrgSession } from "../../lib/outsideSession";
import { OrgAdmins } from "./OrgAdmins";
import { OrgAudit } from "./OrgAudit";
import { OrgDashboard } from "./OrgDashboard";
import { OrgSchools } from "./OrgSchools";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), canGoBack: () => true }),
}));
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  onApi: jest.fn(() => true),
  orgCapabilities: jest.fn(() => ({
    schoolFigures: false,
    schoolKind: true,
    schoolUpdated: true,
    addSchool: false,
    openForSignIn: false,
    schoolAdmins: true,
    openSchoolConsole: true,
    inviteOrgAdmin: false,
    createOrganization: true,
    pageViewLog: false,
    schoolAccess: true,
  })),
  fetchMyOrganizations: jest.fn(),
  fetchAllMyOrganizationTenantSummaries: jest.fn(),
  fetchOrganizationTenantSummaries: jest.fn(),
  apiFetchOrgSchoolAdmins: jest.fn(),
  fetchOrgAdminsForOwnOrg: jest.fn(),
  fetchOrganizationAccessLog: jest.fn(),
  apiSetActiveSchool: jest.fn(),
}));

const m = (fn: unknown) => fn as jest.Mock;
const fetchMyOrganizations = m(shared.fetchMyOrganizations);
const fetchAllMyOrganizationTenantSummaries = m(shared.fetchAllMyOrganizationTenantSummaries);
const fetchOrganizationTenantSummaries = m(shared.fetchOrganizationTenantSummaries);
const apiFetchOrgSchoolAdmins = m(shared.apiFetchOrgSchoolAdmins);
const fetchOrgAdminsForOwnOrg = m(shared.fetchOrgAdminsForOwnOrg);
const fetchOrganizationAccessLog = m(shared.fetchOrganizationAccessLog);

const session: OrgSession = {
  role: "org_admin",
  accent: "#1B4D2E",
  profileId: "org-user-1",
  fullName: "Miriam Karanja",
  organizations: [{ id: "org-1", name: "Kijani Trust", slug: "kijani-trust", status: "active" }],
};

describe("Organization console screens", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fetchMyOrganizations.mockResolvedValue([
      {
        id: "org-1",
        name: "Kijani Trust",
        slug: "kijani-trust",
        kind: "group_owner",
        county: null,
        contact_name: null,
        contact_email: null,
        contact_phone: null,
        status: "active",
        created_at: "2026-01-01T00:00:00Z",
        created_by: null,
      },
    ]);
    fetchAllMyOrganizationTenantSummaries.mockResolvedValue([
      {
        tenant_id: "t-1",
        organization_id: "org-1",
        name: "Kijani Ridge High",
        slug: "kijani-ridge",
        institution_type: "k12",
        higher_ed_subtype: null,
        delivery_mode: "in_person",
        status: "active",
        active_students: 0,
        present_today: 0,
        present_today_pm: 0,
        fees_billed_cents: 0,
        fees_collected_cents: 0,
        updated_at: "2026-12-01T09:00:00Z",
      },
    ]);
    fetchOrganizationTenantSummaries.mockImplementation(() => fetchAllMyOrganizationTenantSummaries());
    apiFetchOrgSchoolAdmins.mockResolvedValue([
      { userId: "a-1", fullName: "David Kimani", email: "david@kijani.org", status: "active", since: "2026-02-01T00:00:00Z" },
    ]);
    fetchOrgAdminsForOwnOrg.mockResolvedValue([
      { id: "org-user-1", full_name: "Miriam Karanja", email: "miriam@kijani.org", is_you: true, status: "active", since: "2026-01-01T00:00:00Z" },
    ]);
    fetchOrganizationAccessLog.mockResolvedValue([
      {
        id: "log-1",
        organization_id: "org-1",
        profile_id: "org-user-1",
        tenant_id: "t-1",
        school_name: "Kijani Ridge High",
        action: "org.school.viewed",
        accessed_at: "2026-12-01T10:00:00Z",
      },
    ]);
  });

  it("renders OrgDashboard without 0 learner or fee figures when schoolFigures is false", async () => {
    await renderIn("light", <OrgDashboard session={session} />);
    await act(async () => {});

    expect(screen.getByText("Kijani Trust")).toBeTruthy();
    expect(screen.queryByText("Active learners")).toBeNull();
    expect(screen.queryByText("Fees collected")).toBeNull();
  });

  it("renders OrgSchools and loads school admins in the sheet", async () => {
    await renderIn("light", <OrgSchools session={session} />);
    await act(async () => {});

    expect(screen.getByText("Kijani Ridge High")).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByText("Kijani Ridge High"));
    });

    expect(apiFetchOrgSchoolAdmins).toHaveBeenCalledWith("org-1", "t-1");
    expect(screen.getByText("David Kimani")).toBeTruthy();
  });

  it("offers Act inside school for active member schools and selects tenant context", async () => {
    const onActInsideSchool = jest.fn();
    await renderIn("light", <OrgSchools session={session} onActInsideSchool={onActInsideSchool} />);
    await act(async () => {});

    await act(async () => {
      fireEvent.press(screen.getByText("Kijani Ridge High"));
    });
    await act(async () => {
      fireEvent.press(screen.getByText("Act inside school"));
    });

    expect(shared.apiSetActiveSchool).toHaveBeenCalledWith("t-1", "org_admin");
    expect(onActInsideSchool).toHaveBeenCalledWith({
      orgId: "org-1",
      orgName: "Kijani Trust",
      schoolId: "t-1",
      schoolName: "Kijani Ridge High",
    });
  });

  it("renders OrgAdmins and OrgAudit", async () => {
    await renderIn("light", <OrgAdmins session={session} />);
    await act(async () => {});
    expect(screen.getByText("Miriam Karanja (You)")).toBeTruthy();

    await renderIn("light", <OrgAudit session={session} />);
    await act(async () => {});
    expect(screen.getByText("org.school.viewed")).toBeTruthy();
  });
});
