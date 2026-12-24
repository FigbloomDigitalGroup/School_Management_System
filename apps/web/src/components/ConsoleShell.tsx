import { createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate, useParams } from "react-router-dom";
import { NAV, API_PASSWORD_MIN_LENGTH, orgCapabilities, apiChangePassword, apiLogout, apiPasswordProblem, createMyOrganization, forgetApiSchools, groupNav, isApiError, normalizeSlug, pageIsNotForInstitution, parentCapabilities, showsMyHr, suggestSlug, userMessage, type Organization, type Role } from "@figbloom/shared";
import { FigbloomBarHost } from "../api/FigbloomBarHost";
import { uiZoom } from "../lib/a11y";
import { isMyHrNav, showsMyHrEntry } from "../lib/myHrNav";
import { SessionCtx } from "../lib/sessionContext";
import { useMyHrStatus } from "../lib/useMyHr";
import { useSlugAvailability } from "../lib/slugAvailability";
import { AccessibilityModal } from "./AccessibilityModal";
import { TwoStepModal } from "./account/TwoStepModal";
import { GuideHostContext, GuidePanel, guideWasOpen, rememberGuideOpen, type GuideBack, type GuideHost, type GuideOptions } from "./GuidePanel";
import { SlugAvailabilityNote } from "./SlugAvailabilityNote";
import { Avatar } from "./Avatar";
import { Icon } from "./Icon";
import { useTenant } from "./TenantTheme";
import { Button } from "./ui/Button";
import { SelectField, TextField } from "./ui/Field";
import { Modal } from "./ui/Modal";
import { useToast } from "./ui/Toast";

/** Opens the shell's Accessibility dialog from a page header. Null outside a
 *  ConsoleShell, where PageHead then shows no accessibility button. */
const OpenAccessibility = createContext<(() => void) | null>(null);

/** Which sidebar headings this person has folded away. Kept on this browser, per person and per console (a teacher's own console and their
 *  admin one have different headings), because it is a way of reading the menu, not data about them. */
const collapsedKey = (userId: string, role: Role) => `figbloom.nav.collapsed.${userId}.${role}`;

function readCollapsed(key: string): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function writeCollapsed(key: string, labels: string[]) {
  try {
    if (labels.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(labels));
  } catch {
    // Private window or blocked storage: the folds just don't outlast the page.
  }
}

/** The roles whose "My account" page is ported (admin/account, teacher/account, staff/account and parent/settings). */
const API_ACCOUNT_ROLES: readonly Role[] = ["school_admin", "teacher", "staff", "parent"];

/** A sidebar entry that does something rather than going to a page: "HR & Payroll" opens another Figbloom product. */
export interface ShellAction {
  key: string;
  label: string;
  icon: string;
  title?: string;
  /** Working on it: the entry is dimmed and says so. */
  busy?: boolean;
  /** A small mark at the end: "external" opens another product in a new tab (↗), "connect" isn't set up yet (+). */
  mark?: "external" | "connect";
  /** A page in this app: the entry is a link to it (and shows as current there); onClick is for other callers' buttons. */
  to?: string;
  onClick: () => void;
}

/** The mark at the end of a side action; its words are for screen readers (and the "+" has a tooltip). */
function ShellActionMark({ mark }: { mark: NonNullable<ShellAction["mark"]> }) {
  if (mark === "external") {
    return (
      <>
        <span aria-hidden className="shrink-0 text-[12px] leading-none opacity-70">↗</span>
        <span className="sr-only">(opens in a new tab)</span>
      </>
    );
  }
  return (
    <>
      <span aria-hidden title="Connect" className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-current text-[11px] leading-none opacity-70">+</span>
      <span className="sr-only">Connect</span>
    </>
  );
}

interface Props {
  role: Role;
  user: { id: string; name: string; roleLabel: string; avatarUrl?: string | null };
  /** Second column: the master list in a master-detail screen. */
  aside?: ReactNode;
  children: ReactNode;
  badges?: Record<string, string>;
  /** org_admin only — there's no `tenant` to read a name/logo from, so OrgShell passes the organization's own name. */
  workspaceName?: string;
  /** org_admin only — every organization this profile administers, including
   *  the current one. Rendered as a switcher when there's more than one;
   *  falls back to the plain static name (previous behavior) otherwise. */
  workspaceOptions?: { slug: string; name: string }[];
  /** Set when an org_admin is acting inside a member school (FIG-391/392) —
   *  a persistent reminder that they are not this school's own admin, with
   *  a way back out. Never set for a school's own school_admin. onExit is a
   *  callback rather than a plain URL so the caller can log the exit before
   *  navigating away. */
  actingBanner?: { orgName: string; schoolName: string; onExit: () => void };
  /** NAV entries this person doesn't get, e.g. Visitors for other staff without the visitor log. */
  hiddenNav?: string[];
  /** A teacher or other staff member who also holds admin areas (20261031000000):
   *  a "Teacher | Admin" switch between their own console and the admin one. */
  consoleSwitch?: { current: "own" | "admin"; ownLabel: string; ownTo: string; adminTo: string };
  /** The Figbloom guide (GuidePanel): a "Guide" button in the sidebar. Absent: no guide here. */
  guide?: GuideOptions;
  /** Entries after the pages that open something else (useHrItem). */
  sideActions?: ShellAction[];
}

/**
 * Desktop shell for the three power-user roles.
 * Expanded with labels by default and collapsible to icons — a support agent
 * hunting one school needs the labels; a bursar who lives here does not.
 */
export function ConsoleShell({ role, user, aside, children, badges = {}, workspaceName, workspaceOptions, actingBanner, hiddenNav, consoleSwitch, guide, sideActions = [] }: Props) {
  // Start collapsed when the labelled sidebar would eat too much of a narrow
  // (or heavily zoomed) window; the person can still expand it.
  const [open, setOpen] = useState(() => window.innerWidth / uiZoom() >= 900);
  const [changingPw, setChangingPw] = useState(false);
  const [twoStepOpen, setTwoStepOpen] = useState(false);
  const [a11yOpen, setA11yOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const foldKey = collapsedKey(user.id, role);
  const [collapsed, setCollapsed] = useState(() => readCollapsed(foldKey));
  const [guideOpen, setGuideOpenState] = useState(() => !!guide && guideWasOpen(user.id));
  const setGuideOpen = (v: boolean) => { setGuideOpenState(v); rememberGuideOpen(user.id, v); };
  const location = useLocation();
  const accountBtn = useRef<HTMLButtonElement>(null);
  const { slug, orgSlug } = useParams();
  const tenant = useTenant();
  const nav = useNavigate();
  // "Classes"/"My classes" are the K-12 homeroom concept (classes.form_level,
  // class_teacher_id); "Courses"/"My sections" are the higher-ed equivalent
  // (semesters, course catalogue, section rosters) — each institution type
  // only ever sees its own, rather than an empty screen shaped for the other.
  // Attendance/Timetable/Messages are still keyed off teaching_assignments/
  // class_id, which no higher-ed tenant populates, so they'd only ever show
  // "no classes" for a lecturer — hidden for the same reason, not because the
  // underlying capability doesn't matter (it's simply not built for course
  // sections yet). Gradebook is the exception: FIG-330 gave it a real
  // higher-ed branch (GpaGradebook), so it stays visible for both.
  // Which screens each kind of institution has is one list in the shared package (institutionPages.ts); the router reads the same list, so a
  // screen left out of the menu is also closed by its address (App.tsx InstitutionGate, FIG-1437). With no school open, it is read as K-12.
  const institutionType = tenant?.institution_type ?? "k12";
  // Transport is meaningless for a fully-online tenant (FIG-358) — hidden
  // here, and the underlying routes are gated the same way in App.tsx, since
  // hiding a nav item alone never blocks the route itself.
  const online = tenant?.delivery_mode === "online";
  // My HR: the shells list their pages statically, so the entry shows only while the API's status says "available".
  // With no person to ask, the hook asks nothing.
  const session = useContext(SessionCtx);
  const myHrApplies = NAV[role].some((i) => isMyHrNav(i.to));
  const myHrStatus = useMyHrStatus({ profile: myHrApplies ? session?.profile ?? null : null, actingForTenant: session?.actingForTenant ?? false });
  const items = NAV[role].filter((item) => {
    if (hiddenNav?.includes(item.to)) return false;
    if (myHrApplies && isMyHrNav(item.to)) {
      return showsMyHrEntry({ to: item.to, available: showsMyHr(myHrStatus), role: session?.profile?.role, acting: session?.actingForTenant ?? false });
    }
    if (pageIsNotForInstitution(item.to, institutionType)) return false;
    if (item.to === "admin/fleet" || item.to === "parent/bus" || item.to === "teacher/buses") return !online;
    // The parent's Timetable page is listed only while `parentCapabilities().timetablePage` allows it.
    if (item.to === "parent/timetable") return parentCapabilities().timetablePage;
    // Only where the school has turned the study helper on (School settings -> AI). admin/study-helper, parent/study-helper and student/study-helper are gated by their page registries and read settings from the API.
    if (item.to === "student/study-helper" || item.to === "parent/study-helper" || item.to === "admin/study-helper") {
      return true;
    }
    return true;
  });
  // Three link-prefix regimes, not two: /platform/* (super_admin, absolute
  // paths as-is), /org/:orgSlug/* (org_admin), /s/:slug/* (everyone else).
  // org_admin was previously falling into the tenant-scoped bucket by
  // elimination (role !== "super_admin"), building hrefs like /s/undefined/schools
  // since useParams() on an /org/* route has no `slug` — nav was completely broken.
  const tenantScoped = role !== "super_admin" && role !== "org_admin";
  const orgScoped = role === "org_admin";
  const hrefFor = (to: string) => tenantScoped
    ? `/s/${slug}/${to.replace(/^\//, "")}`
    : orgScoped
      ? `/org/${orgSlug}/${to.replace(/^\//, "")}`
      : to;
  // The page they're on, as a sidebar `to`, for the guide.
  const prefix = tenantScoped ? `/s/${slug}/` : orgScoped ? `/org/${orgSlug}/` : "/";
  const here = location.pathname.startsWith(prefix) ? location.pathname.slice(prefix.length).replace(/\/$/, "") : "";
  const herePage = items.find((i) => i.to === here) ? here : items.filter((i) => here.startsWith(`${i.to}/`)).map((i) => i.to).sort((a, b) => b.length - a.length)[0] ?? "";
  const guideHost: GuideHost | null = guide ? { role, userId: user.id, items, here: herePage, hrefFor, options: guide } : null;
  const sections = groupNav(items);
  // Going to a page (a link in the page, the guide, the address bar) opens the heading it sits under, so the menu never hides where you are.
  // Folding that heading yourself, while you stay on the page, is left alone: this runs only when the page's heading changes.
  const hereHeading = sections.find((s) => s.items.some((i) => i.to === herePage))?.label ?? null;
  const pageTitleForBar = items.find((i) => i.to === herePage)?.label ?? "Workspace";
  useEffect(() => {
    if (hereHeading) setCollapsed((c) => (c.includes(hereHeading) ? c.filter((l) => l !== hereHeading) : c));
  }, [hereHeading]);
  useEffect(() => writeCollapsed(foldKey, collapsed), [foldKey, collapsed]);
  const toggleHeading = (label: string) => setCollapsed((c) => (c.includes(label) ? c.filter((l) => l !== label) : [...c, label]));
  // The School assistant page hosts the chat itself, so the panel stays out of its way there.
  const guideInPage = herePage === "admin/assistant";
  // A page opened from the School assistant offers the way back to it.
  const guideBack = (location.state as { guideBack?: GuideBack } | null)?.guideBack;
  const backBar = guideBack && guideBack.to !== herePage ? guideBack : null;
  // Only the three roles with a real self-service "My account" screen (FIG-
  // 403) get a clickable avatar — org_admin/super_admin/student have none to
  // send them to yet.
  const ACCOUNT_ROUTE: Partial<Record<Role, string>> = { school_admin: "admin/account", teacher: "teacher/account", parent: "parent/settings", staff: "staff/account" };
  // Only the roles whose account page is ported get "My account" (API_ACCOUNT_ROLES); the rest have only Accessibility,
  // Change password and Sign out.
  const accountTo = !API_ACCOUNT_ROLES.includes(role) ? undefined : ACCOUNT_ROUTE[role];
  const accountHref = accountTo
    ? (tenantScoped ? `/s/${slug}/${accountTo}` : orgScoped ? `/org/${orgSlug}/${accountTo}` : accountTo)
    : null;

  async function signOut() {
    const res = await apiLogout();
    forgetApiSchools();
    if (res.figbloomSignOutUrl) {
      window.location.assign(res.figbloomSignOutUrl);
      return;
    }
    if (document.documentElement.dataset.figbloomBar === "on") {
      window.location.assign(`https://erp.figbloom.org/auth/figbloom/sign-out?return=${encodeURIComponent(`${window.location.origin}/auth/figbloom/signed-out`)}`);
      return;
    }
    nav("/signin", { replace: true });
    return;
  }

  return (
    <OpenAccessibility.Provider value={() => setA11yOpen(true)}>
    <div className="flex h-screen flex-col overflow-hidden bg-white">
      <FigbloomBarHost role={role} pageName={pageTitleForBar} />
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-white">
      {/* Header and account footer stay put; only the page list between them
          scrolls. Previously the whole column was overflow-hidden, so on a
          short or zoomed-in window the footer (Sign out included) was simply
          clipped off the bottom with no way to reach it. The nav itself also
          scrolls as a last resort for windows too short even for that. */}
      <nav
        aria-label="Main"
        className="no-scrollbar flex shrink-0 flex-col gap-0.5 overflow-y-auto overflow-x-hidden px-3 py-4 transition-[width] duration-150"
        style={{ width: open ? 224 : 68, background: tenantScoped ? "var(--accent-deep)" : "#17402A" }}
      >
        <div className="flex min-h-[34px] shrink-0 items-center gap-3 px-0.5 pb-2">
          <div className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] bg-white p-1">
            <img
              src={tenantScoped && tenant?.logo_url ? tenant.logo_url : "/figbloom-mark.png"}
              alt={tenantScoped ? tenant?.name ?? "School" : workspaceName ?? "Figbloom"}
              className="h-full w-full object-contain"
            />
          </div>
          {open && orgScoped && workspaceOptions ? (
            <WorkspaceSwitcher current={workspaceName ?? "Figbloom"} options={workspaceOptions} />
          ) : (
            open && (
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14.5px] font-semibold tracking-tight text-white">
                  {tenantScoped ? tenant?.name ?? "School" : workspaceName ?? "Figbloom"}
                </div>
                <div className="truncate font-mono text-[8.5px] tracking-[0.1em] text-white/50">
                  {tenantScoped ? "SCHOOL WORKSPACE" : orgScoped ? "ORGANIZATION CONSOLE" : "PLATFORM CONSOLE"}
                </div>
              </div>
            )
          )}
          {open && (
            <button
              onClick={() => setOpen(false)}
              aria-expanded={open}
              title="Collapse menu"
              className="hit ml-auto grid h-7 w-7 shrink-0 place-items-center rounded-md text-white/60 hover:bg-white/10"
            >
              <Icon name="back" size={13} />
            </button>
          )}
        </div>
        {!open && (
          <button
            onClick={() => setOpen(true)}
            aria-expanded={open}
            title="Expand menu"
            className="hit mx-auto mb-2 grid h-7 w-7 shrink-0 place-items-center rounded-md text-white/60 hover:bg-white/10"
          >
            <Icon name="forward" size={13} />
          </button>
        )}

        {consoleSwitch && open && (
          <div role="group" aria-label="Console" className="mb-2 grid shrink-0 grid-cols-2 gap-0.5 rounded-[9px] bg-white/10 p-0.5">
            {([["own", consoleSwitch.ownLabel, consoleSwitch.ownTo], ["admin", "Admin", consoleSwitch.adminTo]] as const).map(([key, label, to]) => (
              <NavLink
                key={key}
                to={`/s/${slug}/${to}`}
                aria-current={consoleSwitch.current === key ? "page" : undefined}
                className={`hit rounded-[7px] px-2 py-1.5 text-center text-small ${consoleSwitch.current === key ? "bg-white font-semibold text-forest" : "text-white/75 hover:bg-white/10"}`}
              >
                {label}
              </NavLink>
            ))}
          </div>
        )}
        {consoleSwitch && !open && (
          <NavLink
            to={`/s/${slug}/${consoleSwitch.current === "own" ? consoleSwitch.adminTo : consoleSwitch.ownTo}`}
            title={consoleSwitch.current === "own" ? "Switch to the admin console" : `Switch to the ${consoleSwitch.ownLabel.toLowerCase()} console`}
            className="hit mx-auto mb-2 grid h-7 w-7 shrink-0 place-items-center rounded-md text-white/60 hover:bg-white/10"
          >
            <Icon name="cycle" size={13} />
          </NavLink>
        )}

        <div className="no-scrollbar -mx-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1">
        {/* Each heading folds its pages away and opens them again; they all start open. Collapsed to icons, a thin line stands in for the
            heading and every page stays on show, since an icon is the only way to reach it. */}
        {sections.map((section, i) => {
          const links = section.items.map((it) => {
            const to = hrefFor(it.to);
            return (
              <NavLink
                key={it.to}
                to={to}
                end
                title={it.label}
                className={({ isActive }) =>
                  [
                    "hit flex items-center gap-3 overflow-hidden whitespace-nowrap rounded-[9px] px-2.5",
                    open ? "" : "justify-center",
                    isActive ? "bg-white font-semibold text-forest" : "text-white/75 hover:bg-white/10",
                  ].join(" ")
                }
                style={{ height: 38 }}
              >
                <Icon name={it.icon} />
                {open && <span className="flex-1 truncate text-body">{it.label}</span>}
                {open && badges[it.to] && (
                  <span className="rounded-full bg-orange px-1.5 font-mono text-[10px] text-white">{badges[it.to]}</span>
                )}
              </NavLink>
            );
          });
          if (!section.label) return <div key="top" className="flex flex-col gap-0.5">{links}</div>;
          const label = section.label;
          const folded = open && collapsed.includes(label);
          const listId = `nav-section-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
          // Folded away, a page's badge (unread, waiting) would go with it: the heading carries a dot instead.
          const flagged = folded && section.items.some((it) => badges[it.to]);
          return (
            // Not a labelled group (role="group" aria-label): getByLabel("Class") and the like match a label by substring, and a heading
            // called "Timetable & classes" or "School" would answer to a form field's name. The heading is a button named by its own text.
            <div key={label} className="flex flex-col gap-0.5">
              {open ? (
                <button
                  type="button"
                  onClick={() => toggleHeading(label)}
                  aria-expanded={!folded}
                  aria-controls={folded ? undefined : listId}
                  className="hit mt-2.5 flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-[10px] tracking-[0.12em] text-white/60 hover:bg-white/10 hover:text-white"
                >
                  <span className="min-w-0 flex-1 truncate">{label.toUpperCase()}</span>
                  {flagged && (
                    <>
                      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange" />
                      <span className="sr-only">, something here needs a look</span>
                    </>
                  )}
                  <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" className={`shrink-0 transition-transform duration-150 ${folded ? "-rotate-90" : ""}`}>
                    <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              ) : i > 0 && <div aria-hidden className="mx-2 my-1.5 border-t border-white/10" />}
              {!folded && <div id={listId} className="flex flex-col gap-0.5">{links}</div>}
            </div>
          );
        })}
        {sideActions.length > 0 && (
          // Other Figbloom products: set apart, so they don't read as the last entry of the heading above.
          <div className="mt-1 flex flex-col gap-0.5 border-t border-white/10 pt-1.5">
            {sideActions.map((a) => {
              const look = (current: boolean) =>
                `hit flex w-full shrink-0 items-center gap-3 overflow-hidden whitespace-nowrap rounded-[9px] px-2.5 text-left disabled:opacity-60 ${current ? "bg-white font-semibold text-forest" : "text-white/75 hover:bg-white/10"} ${open ? "" : "justify-center"}`;
              const inside = (
                <>
                  <Icon name={a.icon} />
                  {open && <span className="flex-1 truncate text-body">{a.label}</span>}
                  {open && a.busy && <span className="font-mono text-[10px] text-white/60">Opening…</span>}
                  {open && !a.busy && a.mark && <ShellActionMark mark={a.mark} />}
                </>
              );
              return a.to ? (
                <NavLink key={a.key} to={a.to} title={a.title ?? a.label} className={({ isActive }) => look(isActive)} style={{ height: 38 }}>
                  {inside}
                </NavLink>
              ) : (
                <button
                  key={a.key}
                  type="button"
                  onClick={a.onClick}
                  disabled={a.busy}
                  aria-busy={a.busy || undefined}
                  title={a.title ?? a.label}
                  className={look(false)}
                  style={{ height: 38 }}
                >
                  {inside}
                </button>
              );
            })}
          </div>
        )}
        </div>

        <div className="shrink-0 border-t border-white/10 pt-2">
          {guide && !guideInPage && (
            <button
              type="button"
              onClick={() => setGuideOpen(!guideOpen)}
              aria-expanded={guideOpen}
              title="Ask the guide how to do something"
              className={`hit mb-1 flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-[9px] px-2.5 hover:bg-white/10 ${guideOpen ? "bg-white/10 text-white" : "text-white/75"} ${open ? "" : "justify-center"}`}
              style={{ height: 38 }}
            >
              <Icon name="help" />
              {open && <span className="flex-1 truncate text-left text-body">Guide</span>}
            </button>
          )}
          <button
            ref={accountBtn}
            type="button"
            onClick={() => setAccountOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={accountOpen}
            title={`${user.name} — account menu`}
            className={`hit flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-[9px] px-0.5 py-1.5 text-left hover:bg-white/10 ${accountOpen ? "bg-white/10" : ""} ${open ? "" : "justify-center"}`}
          >
            <Avatar id={user.id} name={user.name} url={user.avatarUrl} size={32} />
            {open && (
              <>
                <div className="min-w-0 flex-1 leading-tight">
                  <div className="truncate text-small text-white">{user.name}</div>
                  <div className="font-mono text-[8.5px] text-white/50">{user.roleLabel.toUpperCase()}</div>
                </div>
                <span aria-hidden className="shrink-0 pr-1.5 text-[10px] text-white/50">▴</span>
              </>
            )}
          </button>
        </div>
      </nav>

      {aside && <div className="flex w-[320px] shrink-0 flex-col overflow-hidden border-r border-line bg-[#FAFBFA]">{aside}</div>}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {actingBanner && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-orange-line bg-orange-soft px-5 py-2 text-[12.5px] text-orange-ink">
            <span>
              Acting for <span className="font-semibold">{actingBanner.orgName}</span> inside{" "}
              <span className="font-semibold">{actingBanner.schoolName}</span> — you are not this school's own admin.
            </span>
            <button
              type="button"
              onClick={actingBanner.onExit}
              className="hit shrink-0 font-semibold underline decoration-orange-ink/40 underline-offset-2"
            >
              Exit to organization
            </button>
          </div>
        )}
        <main className="min-w-0 flex-1 overflow-auto">
          {backBar && (
            <div className="sticky top-0 z-20 border-b border-line bg-white/95 px-5 py-2 backdrop-blur print:hidden">
              <button
                type="button"
                onClick={() => nav(hrefFor(backBar.to))}
                className="hit rounded-md px-1.5 py-0.5 text-[12.5px] font-semibold text-forest hover:bg-page"
              >
                ← Back to {backBar.label}
              </button>
            </div>
          )}
          <GuideHostContext.Provider value={guideHost}>{children}</GuideHostContext.Provider>
        </main>
      </div>

      {accountOpen && (
        // Outside the <nav> on purpose: the nav scrolls, and an absolutely
        // positioned menu inside it would be clipped. Anchored to the
        // sidebar's bottom edge, opening to its right, so it works the same
        // expanded or collapsed.
        <AccountMenu
          left={(open ? 224 : 68) + 8}
          user={user}
          accountHref={accountHref}
          anchor={accountBtn}
          onClose={() => setAccountOpen(false)}
          onAccessibility={() => setA11yOpen(true)}
          onChangePassword={() => setChangingPw(true)}
          // Platform and organisation administrators have no "My account" page, so two-step (optional on the API) is in this menu.
          onTwoStep={!accountHref && (role === "super_admin" || role === "org_admin") ? () => setTwoStepOpen(true) : undefined}
          onSignOut={() => void signOut()}
        />
      )}
      {guideHost && guideOpen && !guideInPage && <GuidePanel host={guideHost} onClose={() => setGuideOpen(false)} />}
      {changingPw && <ChangePasswordModal onClose={() => setChangingPw(false)} />}
      {twoStepOpen && <TwoStepModal onClose={() => setTwoStepOpen(false)} />}
      {a11yOpen && <AccessibilityModal onClose={() => setA11yOpen(false)} />}
    </div>
    </div>
    </OpenAccessibility.Provider>
  );
}

/** The avatar/name in the sidebar footer opens this — everything about "me"
 *  in one place, instead of three always-visible rows eating sidebar height. */
function AccountMenu({ left, user, accountHref, anchor, onClose, onAccessibility, onChangePassword, onTwoStep, onSignOut }: {
  left: number;
  user: Props["user"];
  accountHref: string | null;
  anchor: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onAccessibility: () => void;
  onChangePassword: () => void;
  /** Only for the roles with no account page: opens the two-step card. */
  onTwoStep?: () => void;
  onSignOut: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const nav = useNavigate();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const items = () => Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    items()[0]?.focus();
    function onDocClick(e: MouseEvent) {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !anchor.current?.contains(t)) onCloseRef.current();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") { e.stopPropagation(); onCloseRef.current(); anchor.current?.focus(); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const list = items();
      const i = list.indexOf(document.activeElement as HTMLElement);
      list[(i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey, { capture: true });
    return () => { document.removeEventListener("mousedown", onDocClick); document.removeEventListener("keydown", onKey, { capture: true }); };
  }, [anchor]);

  const pick = (fn: () => void) => () => { onClose(); fn(); };
  const itemCls = "hit flex w-full items-center gap-3 px-3.5 text-left text-[13px] text-ink hover:bg-page focus:bg-page focus:outline-none";

  return (
    <div
      ref={menu}
      role="menu"
      aria-label="Account"
      className="animate-rise absolute bottom-3 z-40 w-60 overflow-hidden rounded-xl border border-line bg-white py-1 shadow-lg"
      style={{ left }}
    >
      <div className="flex items-center gap-2.5 border-b border-line-soft px-3.5 pb-2.5 pt-2">
        <Avatar id={user.id} name={user.name} url={user.avatarUrl} size={32} />
        <div className="min-w-0 leading-tight">
          <div className="truncate text-[13px] font-semibold">{user.name}</div>
          <div className="font-mono text-[9.5px] tracking-[0.08em] text-ink-faint">{user.roleLabel.toUpperCase()}</div>
        </div>
      </div>
      {accountHref && (
        <button type="button" role="menuitem" className={itemCls} onClick={pick(() => nav(accountHref))}>
          <Icon name="people" size={13} /> My account
        </button>
      )}
      <button type="button" role="menuitem" className={itemCls} onClick={pick(onAccessibility)}>
        <Icon name="text" size={13} /> Accessibility
      </button>
      <button type="button" role="menuitem" className={itemCls} onClick={pick(onChangePassword)}>
        <Icon name="gear" size={13} /> Change password
      </button>
      {onTwoStep && (
        <button type="button" role="menuitem" className={itemCls} onClick={pick(onTwoStep)}>
          <Icon name="access" size={13} /> Two-step verification
        </button>
      )}
      <div className="my-1 border-t border-line-soft" />
      <button type="button" role="menuitem" className={`${itemCls} font-semibold`} onClick={pick(onSignOut)}>
        <Icon name="signout" size={13} /> Sign out
      </button>
    </div>
  );
}

/** Every org_admin gets this instead of the plain static workspace name —
 *  jump between orgs without signing out, and spin up an additional one. */
function WorkspaceSwitcher({ current, options }: { current: string; options: { slug: string; name: string }[] }) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const nav = useNavigate();

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey, { capture: true });
    return () => { document.removeEventListener("mousedown", onDocClick); document.removeEventListener("keydown", onKey, { capture: true }); };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative min-w-0 flex-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="listbox"
        className="flex w-full items-center gap-1 overflow-hidden whitespace-nowrap rounded-md text-left hover:bg-white/10"
      >
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14.5px] font-semibold tracking-tight text-white">{current}</div>
          <div className="font-mono text-[8.5px] tracking-[0.1em] text-white/50">ORGANIZATION CONSOLE</div>
        </div>
        <span aria-hidden className="shrink-0 pr-1 text-[10px] text-white/50">▾</span>
      </button>

      {open && (
        <div className="absolute left-0 top-full z-20 mt-1.5 w-64 overflow-hidden rounded-lg border border-line bg-white py-1 shadow-lg">
          {options.map((o) => (
            <button
              key={o.slug}
              type="button"
              onClick={() => { setOpen(false); nav(`/org/${o.slug}/dashboard`); }}
              className={`block w-full truncate px-3 py-2 text-left text-[13px] hover:bg-page ${o.name === current ? "font-semibold text-forest" : "text-ink"}`}
            >
              {o.name}
            </button>
          ))}
          <div className="mt-1 border-t border-line-soft pt-1">
            {options.length > 1 && (
              <button
                type="button"
                onClick={() => { setOpen(false); nav("/org-picker"); }}
                className="block w-full px-3 py-2 text-left text-[12.5px] font-medium text-ink-muted hover:bg-page"
              >
                All organizations
              </button>
            )}
            {/* Only where orgCapabilities() allows self-service organisations. */}
            {orgCapabilities().createOrganization && (
              <button
                type="button"
                onClick={() => { setOpen(false); nav("/signup"); }}
                className="block w-full px-3 py-2 text-left text-[12.5px] font-medium text-forest hover:bg-page"
              >
                + Create new organization
              </button>
            )}
          </div>
        </div>
      )}

      {creating && <CreateOrganizationModal onClose={() => setCreating(false)} />}
    </div>
  );
}

const ORG_KIND_OPTIONS: { value: Organization["kind"]; label: string }[] = [
  { value: "group_owner", label: "I own/manage a group of schools" },
  { value: "government", label: "National government body" },
  { value: "county", label: "County government" },
  { value: "constituency", label: "Constituency" },
];

const ORG_SLUG_RE = /^[a-z0-9-]{3,40}$/;

/** The in-app "+ Create new organization" flow (FIG-394) — same shape as the
 *  public Signup.tsx form, minus the account fields: this org_admin already
 *  has a login, so create-organization just links it to a new org rather
 *  than making a second account. Lands 'pending', same one-click staff
 *  approval every self-registered org goes through — navigating there shows
 *  App.tsx's existing PendingOrgHold screen, no new "success" state needed. */
function CreateOrganizationModal({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const toast = useToast();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [kind, setKind] = useState<Organization["kind"]>("group_owner");
  const [county, setCounty] = useState("");
  const [saving, setSaving] = useState(false);

  const slugValue = normalizeSlug(slugTouched ? slug : (name ? suggestSlug(name) : ""));
  const slugOk = ORG_SLUG_RE.test(slugValue);
  const availability = useSlugAvailability("organization", slugValue, county);

  async function submit() {
    if (!name.trim()) { toast("Give the organization a name.", "error"); return; }
    if (!slugOk) { toast("Pick a valid address — 3-40 lowercase letters, numbers and hyphens.", "error"); return; }
    if (availability.status === "taken") { toast(`schoolmanagement.figbloom.org/org/${slugValue} is already taken. Pick one of the suggestions under the field.`, "error"); return; }
    setSaving(true);
    try {
      const result = await createMyOrganization({
        name: name.trim(),
        slug: slugValue,
        kind,
        county: county.trim() || undefined,
      });
      onClose();
      nav(`/org/${result.slug}/dashboard`);
    } catch (err) {
      toast(err instanceof Error ? `Could not create the organization: ${err.message}` : "Could not create the organization.", "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="New workspace"
      title="Create an organization"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void submit()} disabled={saving}>
            {saving ? "Creating…" : "Create organization"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <p className="text-[12.5px] leading-relaxed text-ink-muted">
          A separate workspace with its own schools — useful for a distinct group, region, or program you run
          alongside this one. It starts pending review, same as any new organization.
        </p>
        <TextField id="new-org-name" label="Organization name" placeholder="e.g. Riverside Schools Trust" value={name} onChange={(e) => setName(e.target.value)} />
        <TextField
          id="new-org-slug" label="Web address" mono placeholder={slugValue || "riverside-schools-trust"}
          value={slugTouched ? slug : slugValue}
          hint={slugOk && availability.status === "idle" ? `schoolmanagement.figbloom.org/org/${slugValue}` : undefined}
          error={slugTouched && slug && !slugOk ? "3-40 characters, lowercase letters, numbers and hyphens only." : undefined}
          onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }}
        />
        <SlugAvailabilityNote slug={slugValue} noun="organization" base="schoolmanagement.figbloom.org/org/" availability={availability}
          onPick={(s) => { setSlugTouched(true); setSlug(s); }} />
        <SelectField id="new-org-kind" label="What best describes it?" value={kind} onChange={(e) => setKind(e.target.value as Organization["kind"])} options={ORG_KIND_OPTIONS} />
        <TextField id="new-org-county" label="County (optional)" placeholder="e.g. Kiambu" value={county} onChange={(e) => setCounty(e.target.value)} />
      </div>
    </Modal>
  );
}

function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  // The server asks for the current password too, and ends the person's other sessions.
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    setError("");
    if (!current) { setError("Enter your current password."); return; }
    const tooShort = apiPasswordProblem(password);
    if (tooShort) { setError(tooShort); return; }
    if (password !== confirm) { setError("The passwords don't match."); return; }
    setBusy(true);
    try {
      await apiChangePassword(current, password);
      toast("Password changed.");
      onClose();
    } catch (err) {
      setError(isApiError(err) && err.code === "unauthorized" ? "The current password is not right." : userMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submit();
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="Change password"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void submit()} disabled={busy}>
            {busy ? "Saving…" : "Change password"}
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="grid gap-3.5">
        <TextField id="current-pw" label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        <TextField id="new-pw" label="New password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} hint={`At least ${API_PASSWORD_MIN_LENGTH} characters, with letters and numbers.`} />
        <TextField id="new-pw2" label="Confirm password" type="password" value={confirm} error={error} onChange={(e) => setConfirm(e.target.value)} />
      </form>
    </Modal>
  );
}

/**
 * The universal-access figure, drawn rather than one of Icon's glyphs: the
 * typographic set has nothing people recognise as "accessibility", and this
 * is the one control whose users most need to spot it without hunting.
 */
function AccessibilityGlyph() {
  return (
    <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <circle cx="12" cy="7.2" r="1.3" fill="currentColor" stroke="none" />
      <path d="M7.5 10h9M12 10v4M12 14l-2.5 4.5M12 14l2.5 4.5" />
    </svg>
  );
}

/** Opens the Accessibility dialog. Sits at the right end of every page header
 *  (the same place Bloom HR keeps it) so it's never more than one click away.
 *  Renders nothing outside a ConsoleShell. */
export function AccessibilityButton() {
  const openAccessibility = useContext(OpenAccessibility);
  if (!openAccessibility) return null;
  return (
    <button
      type="button"
      onClick={openAccessibility}
      aria-label="Accessibility settings"
      title="Accessibility: text size, contrast, motion"
      className="hit flex shrink-0 items-center justify-center rounded-md border border-[#D3DAD5] bg-white text-ink-muted transition hover:bg-page hover:text-ink"
    >
      <AccessibilityGlyph />
    </button>
  );
}

/** Page header used by every console screen; the Accessibility button always comes last. */
export function PageHead({ eyebrow, title, blurb, actions, back }: {
  eyebrow: string;
  title: string;
  blurb?: string;
  actions?: ReactNode;
  /** A way back to the page this one is opened from (a report's "All reports"), shown above the eyebrow. */
  back?: { to: string; label: string };
}) {
  return (
    <header className="border-b border-line bg-white px-7 pb-5 pt-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {back && (
            <NavLink to={back.to} end className="hit mb-2 inline-flex items-center gap-1.5 text-[12.5px] font-medium text-forest hover:underline">
              <span aria-hidden>←</span>{back.label}
            </NavLink>
          )}
          <div className="font-mono text-micro tracking-[0.12em] text-ink-faint">{eyebrow.toUpperCase()}</div>
          <h1 className="mt-1.5 text-h2 font-semibold tracking-tight">{title}</h1>
          {blurb && <p className="mt-1.5 max-w-[620px] text-[13px] leading-relaxed text-ink-muted">{blurb}</p>}
        </div>
        {/* The buttons wrap onto a second line when they do not fit: kept on one line they ran past the window's edge and the whole
            page scrolled sideways (the Fees page's last buttons were off screen even at 1440 px). */}
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {actions}
          <AccessibilityButton />
        </div>
      </div>
    </header>
  );
}
