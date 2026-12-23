import { alertCategoryLabel, alertUnread, alertWhen, type InAppAlert } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/DataTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";

export const ALERTS_EMPTY_TITLE = "No alerts yet";
export const ALERTS_EMPTY_BODY = "You'll see absence notices from the school here.";

export interface AlertsViewProps {
  alerts: InAppAlert[];
  /** The first page is being read. */
  loading: boolean;
  /** Why the first page, or the page after it, could not be read; null when nothing failed. */
  error: string | null;
  loadingMore: boolean;
  hasMore: boolean;
  /** How many the person has not opened (the API's count, so it can be more than the alerts shown); 0 hides "Mark all as read". */
  unread: number;
  /** "Mark all as read" is being sent. */
  marking: boolean;
  /** Why marking them all read failed, or null. */
  markError: string | null;
  /** The time "now", for "Today" and "Yesterday". Tests pass one. */
  now?: Date;
  onOpen: (alert: InAppAlert) => void;
  onMarkAll: () => void;
  onLoadMore: () => void;
  onRetry: () => void;
}

function Row({ alert, now, onOpen }: { alert: InAppAlert; now: Date | undefined; onOpen: (a: InAppAlert) => void }) {
  const unread = alertUnread(alert);
  const inner = (
    <>
      <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${unread ? "bg-orange" : "bg-transparent"}`} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <Badge tone={alert.category === "attendance" ? "warn" : "muted"}>{alertCategoryLabel(alert.category)}</Badge>
          <span className="text-[11.5px] text-ink-faint">{alertWhen(alert.createdAt, now)}</span>
          {unread && <span className="text-[11.5px] font-semibold text-orange">New</span>}
        </span>
        <span className={`mt-1.5 block text-[14px] leading-snug ${unread ? "font-bold" : "font-medium"}`}>{alert.title}</span>
        {alert.body && <span className="mt-1 block whitespace-pre-line text-[13px] leading-relaxed text-ink-muted">{alert.body}</span>}
      </span>
    </>
  );
  // An unread alert is the button that marks it read; one already read has nothing left to do.
  return (
    <li className="border-b border-line-soft last:border-b-0">
      {unread ? (
        <button type="button" onClick={() => onOpen(alert)} title="Mark as read" className="flex w-full items-start gap-3 bg-orange-soft px-5 py-3.5 text-left hover:brightness-95">
          {inner}
        </button>
      ) : (
        <div className="flex items-start gap-3 px-5 py-3.5">{inner}</div>
      )}
    </li>
  );
}

/**
 * The parent's "Alerts" page: what the school's system has told this parent (a child marked absent, a bus update, a fee invoice),
 * newest first, the unread ones marked. Opening an unread one marks it read; "Mark all as read" clears the lot. The parent loads and
 * pages them; this only shows.
 */
export function AlertsView({ alerts, loading, error, loadingMore, hasMore, unread, marking, markError, now, onOpen, onMarkAll, onLoadMore, onRetry }: AlertsViewProps) {
  if (error && alerts.length === 0) {
    return (
      <div className="max-w-[760px] px-7 py-6">
        <SectionError what="load your alerts" error={new Error(error)} onRetry={onRetry} boxed />
      </div>
    );
  }
  return (
    <div className="grid max-w-[760px] gap-4 px-7 py-6">
      {loading ? (
        <TableSkeleton rows={5} />
      ) : alerts.length === 0 ? (
        <div className="rounded-xl border border-line bg-white"><EmptyState title={ALERTS_EMPTY_TITLE} body={ALERTS_EMPTY_BODY} /></div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-ink-muted" aria-live="polite">{unread > 0 ? `${unread} unread` : "You're up to date."}</p>
            {unread > 0 && <Button onClick={onMarkAll} disabled={marking}>{marking ? "Marking…" : "Mark all as read"}</Button>}
          </div>
          {markError && <p role="alert" className="text-[12.5px] text-warn-ink">Could not mark them as read: {markError.replace(/\.?$/, ".")}</p>}
          <ul aria-label="Alerts" className="overflow-hidden rounded-xl border border-line bg-white">
            {alerts.map((a) => <Row key={a.id} alert={a} now={now} onOpen={onOpen} />)}
          </ul>
          {error && <SectionError what="load more alerts" error={new Error(error)} onRetry={onLoadMore} boxed />}
          {hasMore && !error && (
            <div>
              <Button onClick={onLoadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
