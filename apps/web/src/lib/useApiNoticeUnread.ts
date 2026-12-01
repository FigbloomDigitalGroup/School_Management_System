import { useCallback, useEffect, useState } from "react";
import { apiCountUnreadNotices, subscribeAnnouncements } from "@figbloom/shared";

/**
 * The unread-notices count behind the menu badge on the API build (the Supabase shells keep their own in App.tsx).
 *
 * Read once when the console mounts, and again whenever the inbox poll sees a notice come in or change
 * (`subscribeAnnouncements` polls the inbox on the API). `noticeRead` is what the Notices and Inbox screens call the moment a
 * person opens a notice, through `TeacherNoticesProvider`, so the badge drops at once instead of at the next read. A failed read
 * leaves the badge as it was.
 */
export function useApiNoticeUnread(tenantId: string): { unread: number; noticeRead: () => void } {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => {
      apiCountUnreadNotices(tenantId)
        .then((n) => { if (alive) setUnread(n); })
        .catch(() => {});
    };
    load();
    const unsubscribe = subscribeAnnouncements(tenantId, load);
    return () => { alive = false; unsubscribe(); };
  }, [tenantId]);
  const noticeRead = useCallback(() => setUnread((n) => (n > 0 ? n - 1 : n)), []);
  return { unread, noticeRead };
}
