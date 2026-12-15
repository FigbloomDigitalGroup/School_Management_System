import { useState } from "react";
import { apiSetActiveSchool, onApi } from "@figbloom/shared";
import { ActingForBanner } from "./components/ActingForBanner";
import { ConsoleShell } from "./consoleShell";
import { Stack } from "./consoleStack";
import type { OrgSession } from "./lib/outsideSession";
import { ORG_SCREENS, orgWebUrl } from "./orgScreens";
import { ConsoleAccount } from "./screens/console/ConsoleAccount";
import { OrgAdmins } from "./screens/org/OrgAdmins";
import { OrgAudit } from "./screens/org/OrgAudit";
import { OrgDashboard } from "./screens/org/OrgDashboard";
import { OrgSchools, type ActingSchoolTarget } from "./screens/org/OrgSchools";

/** What the console's second line says about the organizations a person runs. */
export function orgContext(session: OrgSession): string {
  const [only] = session.organizations;
  return session.organizations.length === 1 && only ? only.name : `${session.organizations.length} organizations`;
}

/**
 * An organization administrator's console (FIG-1904): overview, member schools, organization administrators, and audit log on phone.
 */
export function OrgNavigation({ session }: { session: OrgSession }) {
  const [actingSchool, setActingSchool] = useState<ActingSchoolTarget | null>(null);
  const slugs = session.organizations.map((o) => o.slug);
  const waiting = session.organizations.filter((o) => o.status !== "active");
  const [one] = waiting;
  const notice = waiting.length === 0
    ? undefined
    : waiting.length === 1 && one
      ? `${one.name} is ${one.status === "pending" ? "waiting for Figbloom to approve it" : one.status}. Most of the console opens once it is active.`
      : `${waiting.length} of your organizations are not active yet. Most of the console opens once they are.`;

  return (
    <ConsoleShell
      accent={session.accent}
      banner={actingSchool ? (
        <ActingForBanner
          orgName={actingSchool.orgName}
          schoolName={actingSchool.schoolName}
          onExit={() => {
            if (onApi()) apiSetActiveSchool(null, "org_admin");
            setActingSchool(null);
          }}
        />
      ) : undefined}
      home={{ title: "Organization console", context: orgContext(session), person: session.fullName, notice, screens: ORG_SCREENS }}
      webUrl={(screen) => orgWebUrl(slugs, screen.to)}
      phoneScreens={
        <>
          <Stack.Screen name="OrgDashboard">{() => <OrgDashboard session={session} />}</Stack.Screen>
          <Stack.Screen name="OrgSchools">
            {() => (
              <OrgSchools
                session={session}
                actingSchoolId={actingSchool?.schoolId ?? null}
                onActInsideSchool={setActingSchool}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="OrgAdmins">{() => <OrgAdmins session={session} />}</Stack.Screen>
          <Stack.Screen name="OrgAudit">{() => <OrgAudit session={session} />}</Stack.Screen>
        </>
      }
      account={<ConsoleAccount accent={session.accent} fullName={session.fullName} roleLabel="Organization administrator" />}
    />
  );
}
