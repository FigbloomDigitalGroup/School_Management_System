import { ConsoleShell } from "./consoleShell";
import { Stack } from "./consoleStack";
import type { PlatformSession } from "./lib/outsideSession";
import { PLATFORM_SCREENS, platformWebUrl } from "./platformScreens";
import { ConsoleAccount } from "./screens/console/ConsoleAccount";
import { PlatformAudit } from "./screens/platform/PlatformAudit";
import { PlatformInvoices, PlatformSubscriptions } from "./screens/platform/PlatformBilling";
import { PlatformHealth } from "./screens/platform/PlatformHealth";
import { PlatformIncidents } from "./screens/platform/PlatformIncidents";
import { PlatformOrganizations } from "./screens/platform/PlatformOrganizations";
import { PlatformTenants } from "./screens/platform/PlatformTenants";
import { PlatformUsage } from "./screens/platform/PlatformUsage";

/**
 * A platform administrator's console (FIG-1904): Figbloom's customers, billing and operations. For now it is a shell: each area is a
 * card that says it is not on the phone yet and leads to the web.
 */
export function PlatformNavigation({ session }: { session: PlatformSession }) {
  return (
    <ConsoleShell
      accent={session.accent}
      home={{ title: "Platform console", context: "Figbloom", person: session.fullName, screens: PLATFORM_SCREENS }}
      webUrl={(screen) => platformWebUrl(screen.to)}
      phoneScreens={
        <>
          <Stack.Screen name="PlatformTenants">{() => <PlatformTenants session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformOrganizations">{() => <PlatformOrganizations session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformHealth">{() => <PlatformHealth session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformUsage">{() => <PlatformUsage session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformIncidents">{() => <PlatformIncidents session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformSubscriptions">{() => <PlatformSubscriptions session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformInvoices">{() => <PlatformInvoices session={session} />}</Stack.Screen>
          <Stack.Screen name="PlatformAudit">{() => <PlatformAudit session={session} />}</Stack.Screen>
        </>
      }
      account={<ConsoleAccount accent={session.accent} fullName={session.fullName} roleLabel="Platform administrator" />}
    />
  );
}
