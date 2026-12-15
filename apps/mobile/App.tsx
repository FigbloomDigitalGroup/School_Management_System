import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ActivityIndicator, StatusBar, View } from "react-native";
import { CONSOLE_INFO, askWhoIsSignedIn, consolesFor, fetchMyAdminAreas, fetchMyOrganizations, fetchPhoneProfile, fetchPhoneSchool, onApi, onSessionChange, openSession, sessionSchoolSuspended, type AdminArea, type PhoneSchool, type Role } from "@figbloom/shared";
import "./src/lib/client";
import { AdminNavigation } from "./src/adminNavigation";
import { FingerprintLock } from "./src/components/FingerprintLock";
import { NoConnection, SavedCopyFrame } from "./src/components/OfflineNotice";
import { StepUpHost } from "./src/components/StepUpHost";
import { readApiProfile, readSavedForApi } from "./src/lib/apiOpen";
import { clearSessionEnded, sessionEndedReason, subscribeSessionEnded } from "./src/lib/apiSessionEnd";
import { prepareApiSession } from "./src/lib/apiSwitch";
import { ConsoleSwitchProvider, type Console } from "./src/lib/consoleSwitch";
import type { OrgSession, PlatformSession } from "./src/lib/outsideSession";
import { readSavedSession, saveSession, type AppSession } from "./src/lib/savedSession";
import { signOutOfThisPhone } from "./src/lib/signOut";
import { storedUserId } from "./src/lib/storedLogin";
import type { StaffSession } from "./src/lib/staffSession";
import { ParentDataProvider } from "./src/data";
import { Navigation } from "./src/navigation";
import { OrgNavigation } from "./src/orgNavigation";
import { PlatformNavigation } from "./src/platformNavigation";
import { registerPushToken } from "./src/pushNotifications";
import { ChoosePassword } from "./src/screens/ChoosePassword";
import { stopLocationTracking } from "./src/screens/driver/locationTask";
import { SignIn } from "./src/screens/SignIn";
import { StaffNavigation } from "./src/staffNavigation";
import { StudentDataProvider } from "./src/studentData";
import { TeacherNavigation } from "./src/teacherNavigation";
import { accentFor } from "./src/theme";
import { ThemeProvider, useTheme } from "./src/ui/ThemeContext";

/** Everyone this phone can open for: what it saved last time, or a person whose screens are live data. */
type Session = AppSession | StaffSession | OrgSession | PlatformSession;
const staffRoleOf = (role: Role): StaffSession["role"] | null =>
  role === "teacher" || role === "school_admin" || role === "staff" ? role : null;
const isStaff = (session: Session): session is StaffSession => staffRoleOf(session.role) !== null;

/** What only a fresh read of the profile knows: whether the school-issued password still has to be replaced. */
type FreshExtra = { fullName: string; loginId: string | null; mustChoose: boolean };

/**
 * Role and school come from the signed-in profile, not a baked-in constant —
 * mobile has no path to read a tenant slug from, so it is resolved here once
 * at sign-in (and again on every auth state change) and handed down.
 *
 * One app for every role this phone serves: a parent, a learner, a driver, a teacher, a school admin, another member of
 * staff, an organization administrator or a platform administrator gets their own screens from the role on the profile.
 * Whoever holds more than one console (consolesFor: a teacher or other staff member who holds admin areas) can switch
 * between them, and the school's admin screens always ask for the fingerprint.
 *
 * "Cannot reach the server" is not "signed out" (FIG-1487): with no signal the app opens from the identity the
 * phone saved last time (parent and learner, whose figures are cached too), or on a "No connection" page (a driver
 * or staff, whose screens are all live data).
 * Only an answer from the server, or no login stored on the phone, shows the sign-in screen.
 */
function AppContent() {
  const { t, accentInk } = useTheme();
  const [loading, setLoading] = useState(true);
  const [session, setSession] = useState<Session | null>(null);
  // "saved": opened from what the phone saved. "none": signed in, but nothing to show without the server.
  const [connection, setConnection] = useState<"ok" | "saved" | "none">("ok");
  const [retrying, setRetrying] = useState(false);
  const retry = useRef<() => void>(() => {});
  /** What is on screen right now, for a load that runs later than the render that started it. */
  const shown = useRef<Session | null>(null);
  // Set while the school-issued password still has to be replaced; null once it has.
  const [choosePassword, setChoosePassword] = useState<{ fullName: string; loginId: string | null } | null>(null);
  // Choosing a password fires USER_UPDATED, whose reload can read the profile
  // before must_change_password is cleared — don't let that bring the prompt back.
  const passwordChosen = useRef(false);
  // An open session found its school suspended (shared suspended.ts): readProfile only notes it, since
  // signing out can stop to ask about unsent data, which must not run out openSession's wait; the
  // signed-out branch then signs this phone out and sign-in says why.
  const suspendedFound = useRef(false);
  const [suspendedNotice, setSuspendedNotice] = useState(false);
  // Signed in with an account that holds no console and has no screens of its own (a role the app does not know, a member of staff,
  // teacher or driver with no school, an organization administrator with no organization): it is signed out the same way, and
  // sign-in says why instead of just coming back.
  const unsupportedFound = useRef(false);
  const [unsupportedNotice, setUnsupportedNotice] = useState(false);
  // API build only (null on Supabase): why the session ended since the person last signed in -- the server refused it, or its own
  // expiry passed (lib/apiSessionEnd.ts). Sign-in says so, with the school and ID filled in.
  const endedReason = useSyncExternalStore(subscribeSessionEnded, sessionEndedReason);
  // Which console is on screen, for someone who holds more than one. Anyone not on it (or whose first console is another) is on their first.
  const [consoleOn, setConsoleOn] = useState<Console>("own");

  useEffect(() => {
    let alive = true;

    async function load() {
      // API build: the keychain is read (and the Supabase-era login cleared) before anything asks the server who is signed in.
      if (onApi()) await prepareApiSession();
      const opened = await openSession<Session, FreshExtra>({
        whoIsSignedIn: askWhoIsSignedIn,
        storedUserId,
        readProfile: async (userId) => {
          // API build: its own read (lib/apiOpen.ts: a 401 is signed out, the password-change gate, the active school). Supabase's is below.
          if (onApi()) {
            const { read, why } = await readApiProfile(userId);
            if (why === "suspended") suspendedFound.current = true;
            if (why === "unsupported") unsupportedFound.current = true;
            return read;
          }
          const read = await fetchPhoneProfile(userId).then((row) => ({ row }), () => null);
          if (!read) return "no-signal";
          const profile = read.row;
          const staffRole = profile ? staffRoleOf(profile.role) : null;
          const isStaffRole = staffRole !== null;
          const isOutsideRole = !!profile && (profile.role === "org_admin" || profile.role === "super_admin");
          const isSupportedRole = profile && (isStaffRole || isOutsideRole || profile.role === "parent" || profile.role === "student" || profile.role === "driver");
          if (!isSupportedRole || ((profile.role === "driver" || isStaffRole) && !profile.tenant_id)) {
            // A driver or member of staff with no tenant is a data problem (each belongs to exactly one school),
            // not a session this app can serve.
            if (profile) unsupportedFound.current = true;
            return "unsupported";
          }

          // An organization administrator and a platform administrator belong to no school: no school row to read, no school to be
          // suspended. They open their own console; the shell is live data only, so nothing is saved for them.
          if (isOutsideRole) {
            const extra = { fullName: profile.full_name, loginId: profile.login_id, mustChoose: profile.must_change_password };
            if (profile.role === "super_admin") {
              return { session: { role: "super_admin", accent: "#7A1F2B", profileId: userId, fullName: profile.full_name }, extra };
            }
            const read = await fetchMyOrganizations(userId).then((organizations) => ({ organizations }), () => null);
            if (!read) return "no-signal";
            // No organization to open: an account with no membership, the same as a teacher with no school.
            if (read.organizations.length === 0) { unsupportedFound.current = true; return "unsupported"; }
            const organizations = read.organizations.map((o) => ({ id: o.id, name: o.name, slug: o.slug, status: o.status }));
            return { session: { role: "org_admin", accent: "#7A1F2B", profileId: userId, fullName: profile.full_name, organizations }, extra };
          }

          let accent = "#7A1F2B";
          let country = "KE";
          let tenant: PhoneSchool | null = null;
          if (profile.tenant_id) {
            tenant = await fetchPhoneSchool(profile.tenant_id);
            if (tenant?.accent) accent = tenant.accent;
            if (tenant?.country) country = tenant.country;
          }
          // The school row can't be read: if that is because the school was just suspended (my_tenant()
          // hides it until the Auth ban ends the session), this phone is signed out and sign-in says so.
          if (await sessionSchoolSuspended(profile, !!tenant)) {
            suspendedFound.current = true;
            return "unsupported";
          }

          let fresh: Session;
          if (staffRole) {
            // Which admin screens a teacher or other staff member holds. A failed lookup leaves a teacher with their
            // own console only, never more; other staff have nothing else to open, so it is "cannot reach", not "no".
            let adminAreas: AdminArea[] = [];
            if (profile.role !== "school_admin") {
              try { adminAreas = await fetchMyAdminAreas(); } catch { if (profile.role === "staff") return "no-signal"; }
            }
            // Every teacher, school admin and other staff member holds a console (other staff their own staff console, which is
            // what an account with no admin area or only the visitor log opens now); the list is empty only for a role with none.
            if (consolesFor({ role: staffRole, adminAreas }).length === 0) { unsupportedFound.current = true; return "unsupported"; }
            if (!tenant?.name || !tenant.slug) return "no-signal";
            fresh = {
              role: staffRole, accent, profileId: userId, tenantId: profile.tenant_id!, fullName: profile.full_name, country,
              adminAreas, school: { name: tenant.name, slug: tenant.slug }, title: profile.staff_title ?? null,
              // FIG-1514: the register's date and default session follow the school's own time zone.
              timezone: tenant.timezone || "Africa/Nairobi",
            };
          } else if (profile.role === "driver") {
            fresh = { role: "driver", accent, profileId: userId, tenantId: profile.tenant_id!, fullName: profile.full_name };
          } else if (profile.role === "parent" || profile.role === "student") {
            fresh = { role: profile.role, accent, profileId: userId, country, tenantId: profile.tenant_id! };
          } else {
            return "unsupported";
          }
          return { session: fresh, extra: { fullName: profile.full_name, loginId: profile.login_id, mustChoose: profile.must_change_password } };
        },
        readSaved: onApi() ? readSavedForApi : readSavedSession,
        // A driver's screen (assignment, trip, riders) and staff's (rosters, registers, marks, the school's records) are
        // all live data: with nothing to show offline they get the "No connection" page, so nothing is saved for them.
        save: async (userId, saved) => { if (saved.role === "parent" || saved.role === "student") await saveSession(userId, saved); },
      });
      if (!alive) return;

      if (opened.status === "signed-out") {
        passwordChosen.current = false;
        shown.current = null;
        setSession(null); setConnection("ok"); setChoosePassword(null); setConsoleOn("own");
        if (suspendedFound.current) {
          suspendedFound.current = false;
          setSuspendedNotice(true);
          void signOutOfThisPhone();
        } else if (unsupportedFound.current) {
          unsupportedFound.current = false;
          setUnsupportedNotice(true);
          void signOutOfThisPhone();
        }
      } else if (opened.status === "online") {
        setSuspendedNotice(false);
        setUnsupportedNotice(false);
        clearSessionEnded();
        const mustChoose = opened.extra.mustChoose && !passwordChosen.current;
        shown.current = opened.session;
        setSession(opened.session); setConnection("ok");
        setChoosePassword(mustChoose ? { fullName: opened.extra.fullName, loginId: opened.extra.loginId } : null);
      } else if (opened.status === "saved-copy") {
        clearSessionEnded();
        shown.current = opened.session;
        setSession(opened.session); setConnection("saved");
      } else if (!shown.current) {
        // Signed in, server out of reach, nothing saved. (If something is already on screen, leave it.)
        setConnection("none");
      }
      setLoading(false);
    }

    // Try again: back to the spinner for as long as the server takes to answer (or not).
    retry.current = () => {
      setRetrying(true);
      load().catch(() => {}).finally(() => { if (alive) setRetrying(false); });
    };
    load().catch(() => { if (alive) setLoading(false); });
    const stopListening = onSessionChange(() => { load().catch(() => {}); });
    return () => { alive = false; stopListening(); };
  }, []);

  useEffect(() => {
    // Nothing the school sends goes to an organization or platform administrator, so they are not asked for the permission.
    if (session && session.role !== "org_admin" && session.role !== "super_admin") void registerPushToken();
  }, [session]);

  const a = accentFor(session?.accent ?? "#7A1F2B");
  const staff = session && isStaff(session) ? session : null;
  // Every console this person holds; the first is where they open (a teacher on their own, other staff with areas on the admin one).
  const held = session ? consolesFor({ role: session.role, adminAreas: staff?.adminAreas }) : [];
  const current: Console | null = held.includes(consoleOn) ? consoleOn : held[0] ?? null;
  const onAdmin = current === "admin";
  const canSwitch = held.length > 1;
  // From the admin screens, the way out of the required lock is the console they came from (a teacher's "Back to teacher screens").
  const cameFrom = held.find((c) => c !== "admin");

  if (loading) {
    return (
      <SafeAreaProvider>
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.appSurface.page }}>
          <ActivityIndicator size="large" color={accentInk(a.deep)} />
        </View>
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" backgroundColor={a.deep} />
      {session ? (
        // The driver's GPS service has to be stopped before the lock screen can sign them out.
        <FingerprintLock
          key={session.profileId}
          profileId={session.profileId}
          accent={session.accent}
          beforeSignOut={session.role === "driver" ? stopLocationTracking : undefined}
          required={onAdmin}
          onLeave={onAdmin && canSwitch && cameFrom ? { label: CONSOLE_INFO[cameFrom].backLabel, run: () => setConsoleOn(cameFrom) } : undefined}
        >
          <SavedCopyFrame saved={connection === "saved"} statusColor={a.deep} onRetry={() => retry.current()} retrying={retrying}>
            <StepUpHost />
            {choosePassword ? (
              <ChoosePassword
                profileId={session.profileId}
                fullName={choosePassword.fullName}
                loginId={choosePassword.loginId}
                // API build: until the password was chosen the server refused every school read, so read again for the full session.
                onDone={() => { passwordChosen.current = true; setChoosePassword(null); if (onApi()) retry.current(); }}
                // The way out is a prop since the API sign-in reuses this screen as a step (it has its own): see ChoosePassword.tsx.
                onLeave={signOutOfThisPhone}
              />
            ) : session.role === "parent" ? (
              <ParentDataProvider profileId={session.profileId} accent={session.accent} country={session.country} tenantId={session.tenantId}>
                <Navigation role="parent" accent={session.accent} profileId={session.profileId} />
              </ParentDataProvider>
            ) : session.role === "student" ? (
              <StudentDataProvider profileId={session.profileId} accent={session.accent} country={session.country} tenantId={session.tenantId}>
                <Navigation role="student" accent={session.accent} profileId={session.profileId} />
              </StudentDataProvider>
            ) : session.role === "driver" ? (
              <Navigation
                role="driver"
                accent={session.accent}
                profileId={session.profileId}
                driver={{ driverId: session.profileId, tenantId: session.tenantId, fullName: session.fullName }}
              />
            ) : current ? (
              <ConsoleSwitchProvider value={{ current, consoles: held, canSwitch, switchTo: setConsoleOn }}>
                {session.role === "org_admin" ? <OrgNavigation session={session} />
                  : session.role === "super_admin" ? <PlatformNavigation session={session} />
                  : current === "admin" ? <AdminNavigation session={session} />
                  : current === "staff" ? <StaffNavigation session={session} />
                  : <TeacherNavigation session={session} />}
              </ConsoleSwitchProvider>
            ) : null}
          </SavedCopyFrame>
        </FingerprintLock>
      ) : connection === "none" ? (
        <NoConnection onRetry={() => retry.current()} retrying={retrying} onSignOut={() => void signOutOfThisPhone()} />
      ) : <SignIn key={suspendedNotice ? "suspended" : unsupportedNotice ? "unsupported" : endedReason ? "ended" : "sign-in"} suspendedAtStart={suspendedNotice} unsupportedAtStart={unsupportedNotice} endedAtStart={endedReason} />}
    </SafeAreaProvider>
  );
}

/** The theme is chosen once, here, so everything below it -- including the loading screen and sign-in -- is in the right scheme from the first frame. */
export default function App() {
  return (
    <ThemeProvider>
      <AppContent />
    </ThemeProvider>
  );
}
