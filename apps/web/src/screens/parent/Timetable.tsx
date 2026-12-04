import { apiFetchChildTimetable } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ChildTimetableBody } from "../../components/ChildTimetable";
import { EmptyState } from "../../components/ui/DataTable";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useParentData } from "../../lib/parentContext";
import { useAsync } from "../../lib/useAsync";
import { ChildSwitcher } from "./ChildSwitcher";

/**
 * The selected child's weekly timetable on the API build: the newest timetable the school has PUBLISHED for the child's class, the same
 * grid the child sees (`GET .../me/children/{learnerId}/timetable`, `apiFetchChildTimetable`). It is not on the Supabase build (its menu
 * leaves the entry out: `parentCapabilities().timetablePage`).
 */
export function ParentTimetable() {
  const { child, loading: kidsLoading, error: kidsError } = useParentData();
  const { data, loading, error } = useAsync(() => (child ? apiFetchChildTimetable(child.id) : Promise.resolve(null)), [child?.id]);
  return (
    <>
      <PageHead
        eyebrow={child ? `${child.cls} · ADM ${child.adm}` : "Timetable"}
        title={child ? `${child.first}'s timetable` : "Timetable"}
        blurb="The week the school has published for your child's class, period by period."
        actions={<ChildSwitcher />}
      />
      <div className="px-7 py-6">
        {kidsLoading ? (
          <TableSkeleton rows={8} />
        ) : kidsError ? (
          <ChildTimetableBody first="" view={null} loading={false} error={kidsError} />
        ) : !child ? (
          <EmptyState title="No child linked" body="This account is not yet linked to a learner. Contact the school office." />
        ) : (
          <ChildTimetableBody first={child.first} view={data} loading={loading} error={error} />
        )}
      </div>
    </>
  );
}
