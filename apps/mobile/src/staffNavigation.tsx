import { Stack } from "./consoleStack";
import { CallProvider } from "./calls/CallProvider";
import { hrScreensFor } from "./adminScreens";
import { ConsoleShell } from "./consoleShell";
import type { StaffSession } from "./lib/staffSession";
import { useHrLeaveAccess } from "./lib/useHrLeaveAccess";
import { ChatList } from "./screens/chat/ChatList";
import { ChatThread } from "./screens/chat/ChatThread";
import { MyLeave } from "./screens/admin/MyLeave";
import { StaffVisitors } from "./screens/staff/StaffVisitors";
import { TeacherAccount } from "./screens/teacher/Account";
import { TeacherItems } from "./screens/teacher/Items";
import { TeacherNotices } from "./screens/teacher/Notices";
import { staffScreensFor, staffWebUrl } from "./staffScreens";
import { accentFor } from "./theme";

/**
 * Other staff's own console (FIG-1904): notices, chats with colleagues, their items, leave through HR where the school's leave runs
 * there, and Visitors for those who hold that area. The phone has its own Visitors, Notices, Chats, My items and My leave; Loans
 * says it is on the web. Staff who hold admin areas have the school's admin console too, one switch away.
 */
export function StaffNavigation({ session }: { session: StaffSession }) {
  const tint = accentFor(session.accent).deep;
  // Asked of HR once; "Leave" is listed when the answer says the school's leave runs there.
  const hr = useHrLeaveAccess(session.profileId);
  const screens = staffScreensFor({ adminAreas: session.adminAreas, staffLeave: hrScreensFor(session.role, hr).staffLeave === true });

  return (
    // Chats ring and show their unread counts here as in the other consoles.
    <CallProvider profileId={session.profileId}>
      <ConsoleShell
        accent={session.accent}
        home={{ title: "Staff console", context: session.school.name, person: session.fullName, screens }}
        webUrl={(screen) => staffWebUrl(session.school.slug, screen.to)}
        phoneScreens={
          <>
            <Stack.Screen name="Visitors">{() => <StaffVisitors session={session} />}</Stack.Screen>
            <Stack.Screen name="Notices">{() => <TeacherNotices session={session} back />}</Stack.Screen>
            <Stack.Screen name="Chats">
              {() => <ChatList tint={tint} blurb="With parents and your colleagues at the school." empty="Start a chat with a colleague, or with a parent." />}
            </Stack.Screen>
            <Stack.Screen name="ChatThread">{() => <ChatThread tint={tint} />}</Stack.Screen>
            <Stack.Screen name="Items">{() => <TeacherItems session={session} />}</Stack.Screen>
            <Stack.Screen name="MyLeave">{() => <MyLeave session={session} />}</Stack.Screen>
          </>
        }
        account={<TeacherAccount session={session} back={false} />}
      />
    </CallProvider>
  );
}
