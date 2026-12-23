import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { NAV, roleLabel } from "@figbloom/shared";
import { ConsoleShell } from "../components/ConsoleShell";
import { AlertsUnreadProvider, useApiAlertsUnread } from "../lib/alertsUnread";
import { ParentDataProvider } from "../lib/parentContext";
import { TeacherNoticesProvider } from "../lib/teacherNoticesContext";
import { useApiNoticeUnread } from "../lib/useApiNoticeUnread";
import type { SchoolSession } from "./ApiOverview";
import { API_PARENT_PAGES, parentPageDefs } from "./pages";
import { Lazy } from "./pages/Lazy";

// The parent's home is this console's own page, as `admin` and `teacher` are for theirs: it is not registered in pages/parent.pages.tsx.
const ParentHome = lazy(() => import("../screens/parent/Home").then((m) => ({ default: m.ParentHome })));

/**
 * The console of a parent on the new API (the Inbox badge comes from the API inbox's read_at, useApiNoticeUnread). Its pages are registered in `pages/parent.pages.tsx`, like every other
 * area's, and every parent menu entry that is not registered there is hidden and sends the parent home. The parent's children load
 * once for every page (ParentDataProvider) and the chosen child lives in the address (?child=). Which learners are a parent's own is
 * decided by the server on every read; a parent whose link was removed gets no children and each page says so.
 */
export function ApiParentConsole({ session }: { session: SchoolSession }) {
  const home = `/s/${session.tenant.slug}/parent`;
  // The Inbox badge: the inbox says which messages this parent has opened (read_at), and the Inbox page calls noticeRead on opening one.
  const { unread, noticeRead } = useApiNoticeUnread(session.tenant.id);
  // The Alerts badge: the notification engine's own unread count, which the Alerts page lowers as the parent opens alerts.
  const alerts = useApiAlertsUnread(session.tenant.id);
  return (
    <ParentDataProvider>
      <TeacherNoticesProvider value={noticeRead}>
        <AlertsUnreadProvider value={alerts}>
          <ConsoleShell
            role="parent"
            user={{ id: session.profile.id, name: session.profile.full_name, avatarUrl: session.profile.avatar_url, roleLabel: roleLabel(session.tenant, "parent") }}
            hiddenNav={NAV.parent.map((i) => i.to).filter((to) => !API_PARENT_PAGES.includes(to))}
            badges={{ ...(unread ? { "parent/inbox": String(unread) } : {}), ...(alerts.unread ? { "parent/alerts": String(alerts.unread) } : {}) }}
          >
            <Routes>
              <Route path="parent" element={<Lazy><ParentHome /></Lazy>} />
              {parentPageDefs.map((p) => <Route key={p.path} path={p.path} element={p.element} />)}
              <Route path="*" element={<Navigate to={home} replace />} />
            </Routes>
          </ConsoleShell>
        </AlertsUnreadProvider>
      </TeacherNoticesProvider>
    </ParentDataProvider>
  );
}
