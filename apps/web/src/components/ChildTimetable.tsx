import { formatShortDate, localIsoDate, type ChildTimetableView } from "@figbloom/shared";
import { EmptyState } from "./ui/DataTable";
import { TableSkeleton } from "./ui/Skeleton";
import { WeeklyTimetable } from "./WeeklyTimetable";

/**
 * What a parent's Timetable page shows under its heading for the chosen child, whatever the read came back with: the loading skeleton,
 * the server's own words if the read failed, a plain "nothing published yet", a published timetable with no periods, or the week.
 * `view` is null when the school has published nothing for the child's class (or the child has no class this year: the API answers the
 * same for both). `loading` wins over a held answer, so one child's week is never shown under another child's name. `now` is for tests.
 */
export function ChildTimetableBody({ first, view, loading, error, now }: { first: string; view: ChildTimetableView | null; loading: boolean; error: Error | null; now?: Date }) {
  if (error) {
    return (
      <p role="alert" className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
        <span aria-hidden>✕</span>Could not load the timetable: {error.message}
      </p>
    );
  }
  if (loading) return <TableSkeleton rows={8} />;
  if (!view) {
    return (
      <div className="rounded-lg border border-line bg-white">
        <EmptyState
          title="No timetable published yet"
          body={`The school has not published a timetable for ${first}'s class yet, or ${first} is not in a class this year. When the school office publishes one, it will be here.`}
        />
      </div>
    );
  }
  const published = formatShortDate(localIsoDate(new Date(view.publishedAt)));
  if (view.periods === 0) {
    return (
      <div className="rounded-lg border border-line bg-white">
        <EmptyState
          title="The timetable has no periods"
          body={`The school published a timetable for ${view.className} on ${published}, but it has no periods from Monday to Friday. Ask the school office.`}
        />
      </div>
    );
  }
  return (
    <>
      <p className="mb-3 text-[12.5px] text-ink-muted">Published by the school on {published}. A change the school office has not published yet is not shown.</p>
      <WeeklyTimetable week={view.week} emptyBody="The school has not published a timetable for this class yet." now={now} />
    </>
  );
}
