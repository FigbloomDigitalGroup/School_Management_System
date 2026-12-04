import { useStudentData } from "../../lib/studentContext";
import { useTenantSession } from "../../lib/sessionContext";
import { PageHead } from "../../components/ConsoleShell";
import { EmptyState } from "../../components/ui/DataTable";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { WeeklyTimetable } from "../../components/WeeklyTimetable";
import { useAsync } from "../../lib/useAsync";
import { fetchClassTimetable, fetchStudentSchedule, onApi, studentCapabilities } from "@figbloom/shared";

/**
 * The weekly timetable is real per-class data (timetable_slots), fetched
 * once the student's class is known. Desktop gets the whole week as one
 * grid instead of a single scrollable day (`WeeklyTimetable`, which a
 * parent's Timetable page draws too).
 */
export function StudentTimetable() {
  const { tenant } = useTenantSession();
  const higherEd = tenant.institution_type === "higher_ed";
  // A higher-education learner's week is their sections' periods, which the API does not give a learner (finding student-web-4).
  const noSchedule = higherEd && !studentCapabilities().higherEdPages;
  const { data, loading, error: studentError } = useStudentData();
  const { data: timetable, loading: timetableLoading, error: timetableError } = useAsync(
    () => {
      if (!data || noSchedule) return Promise.resolve(null);
      if (higherEd) return fetchStudentSchedule(data.studentId);
      return data.classId ? fetchClassTimetable(data.classId) : Promise.resolve(null);
    },
    [data?.studentId, data?.classId, higherEd, noSchedule],
  );
  const error = studentError ?? timetableError;

  if (error) {
    return (
      <>
        <PageHead eyebrow="Timetable" title="Timetable" />
        <div className="px-7 py-6">
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load the timetable: {error.message}
          </p>
        </div>
      </>
    );
  }

  if (loading || (data && timetableLoading)) {
    return (
      <>
        <PageHead eyebrow="Timetable" title="Loading…" />
        <div className="px-7 py-6"><TableSkeleton rows={8} /></div>
      </>
    );
  }

  if (!data) {
    return (
      <>
        <PageHead eyebrow="Timetable" title="Timetable" />
        <div className="px-7 py-6">
          <EmptyState title="No learner record" body="This login is not yet linked to a learner record. Contact the school office." />
        </div>
      </>
    );
  }

  if (noSchedule) {
    return (
      <>
        <PageHead eyebrow="Timetable" title="Timetable" />
        <div className="px-7 py-6">
          <EmptyState title="Not on the new system yet" body="Your timetable, made up of the courses you take, is not here yet. Ask at the school office for your times." />
        </div>
      </>
    );
  }

  const week = timetable ?? { Mon: [], Tue: [], Wed: [], Thu: [], Fri: [] };

  return (
    <>
      <PageHead eyebrow="Timetable" title={data.className || "Timetable"} blurb="Your full week, period by period." />

      <div className="px-7 py-6">
        <WeeklyTimetable
          week={week}
          emptyBody={onApi()
            ? "This class's timetable has not been published yet. Ask the school office."
            : "This class does not have a timetable configured yet."}
        />
      </div>
    </>
  );
}
