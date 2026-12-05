import { ConsoleShell } from "./consoleShell";
import type { PlatformSession } from "./lib/outsideSession";
import { ConsoleAccount } from "./screens/console/ConsoleAccount";
import { PLATFORM_SCREENS, platformWebUrl } from "./platformScreens";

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
      account={<ConsoleAccount accent={session.accent} fullName={session.fullName} roleLabel="Platform administrator" />}
    />
  );
}
