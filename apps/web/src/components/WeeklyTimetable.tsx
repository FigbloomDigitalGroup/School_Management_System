import { currentPeriodIndex, todayWeekday, type TimetableRow, type Weekday } from "@figbloom/shared";
import { Cell, DataTable, Mono } from "./ui/DataTable";

/**
 * A class's week as one grid, Monday to Friday: the time of each period down the side, the subject, room and teacher in each box, and the
 * period that is on now marked "NOW". It is what a learner's Timetable page and a parent's both draw, so the two cannot drift apart.
 * `week` is day -> rows of `[start, subject, room, teacher]` (the shape `fetchClassTimetable` and `apiFetchChildTimetable` give).
 * `now` is for tests: the real clock otherwise.
 */
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"] as const;
const DAY_LABEL: Record<(typeof DAYS)[number], string> = {
  Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday",
};
interface PeriodRow {
  i: number;
  time: string;
}

export function WeeklyTimetable({ week, emptyBody, now }: { week: Record<Weekday, TimetableRow[]>; emptyBody: string; now?: Date }) {
  const periodCount = Math.max(...DAYS.map((d) => week[d].length), 0);
  const rows: PeriodRow[] = Array.from({ length: periodCount }, (_, i) => ({
    i,
    time: DAYS.map((d) => week[d][i]?.[0]).find(Boolean) ?? "",
  }));

  const nowDay = todayWeekday(now);
  const nowIdx = nowDay ? currentPeriodIndex(week[nowDay], now) : -1;

  return (
    <DataTable
      title="Weekly timetable"
      minWidth="920px"
      columns={[
        { key: "time", header: "Time", width: "0.55fr", render: (r: PeriodRow) => <Mono>{r.time}</Mono> },
        ...DAYS.map((d) => ({
          key: d,
          header: DAY_LABEL[d],
          width: "1fr",
          render: (r: PeriodRow) => {
            const period = week[d][r.i];
            const isNow = d === nowDay && r.i === nowIdx;
            if (!period) return <span className="text-[12px] text-ink-faint">—</span>;
            return (
              <div className={`rounded-md px-2 py-1 ${isNow ? "bg-orange-soft" : ""}`}>
                <Cell sub={[period[2], period[3]].filter(Boolean).join(" · ")}>{period[1]}</Cell>
                {isNow && <span className="mt-1 inline-block rounded-full bg-orange px-2 py-0.5 text-[10px] font-bold text-white">NOW</span>}
              </div>
            );
          },
        })),
      ]}
      rows={rows}
      rowKey={(r) => String(r.i)}
      empty={{ title: "No timetable set", body: emptyBody }}
    />
  );
}
