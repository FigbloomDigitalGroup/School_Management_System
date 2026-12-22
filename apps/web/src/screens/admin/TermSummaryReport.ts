import { formatMoney, gradeFor, type TermReport } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";

/**
 * The School reports page as one sheet: a row per class with the three things the page shows in three tables (attendance, fee collection and
 * the latest published exam's mean), so it can be printed or opened in a spreadsheet. It only reads what `fetchTermReport` loaded; no figure is
 * worked out anywhere else, and the wording for "nothing yet" is the page's own ("No data", "Not billed", "No marks").
 */

export interface ClassSummaryRow {
  name: string;
  attendancePct: string;
  attendanceEntries: string;
  feesBilled: string;
  feesPaid: string;
  feesCollectedPct: string;
  feesBalance: string;
  classMean: string;
  learnersMarked: string;
}

const pct = (part: number, whole: number) => Math.round((part / whole) * 100);

export function classSummaryRow(data: TermReport, cls: TermReport["classes"][number], country: string): ClassSummaryRow {
  const a = data.attendanceByClass.get(cls.id);
  const f = data.feeByClass.get(cls.id);
  const m = data.meanByClass.get(cls.id);
  const billed = f?.billed ?? 0;
  const paid = f?.paid ?? 0;
  return {
    name: cls.name,
    attendancePct: a && a.total > 0 ? `${pct(a.present, a.total)}%` : "No data",
    attendanceEntries: String(a?.total ?? 0),
    feesBilled: formatMoney(billed, country),
    feesPaid: formatMoney(paid, country),
    feesCollectedPct: f && f.billed > 0 ? `${pct(f.paid, f.billed)}%` : "Not billed",
    feesBalance: formatMoney(Math.max(billed - paid, 0), country),
    classMean: m ? `${m.mean} · ${gradeFor(m.mean, m.scheme)}` : "No marks",
    learnersMarked: m ? `${m.marked} of ${m.roster}` : "—",
  };
}

/** The report's spec, or null while it has not loaded (or the school has no term). */
export function termSummarySpec(data: TermReport | null, country: string): ReportSpec<ClassSummaryRow> | null {
  if (!data || !data.term) return null;
  const entriesHeader = data.percentageMode === "day" ? "Learner-days" : "Register entries";
  const columns: ReportColumn<ClassSummaryRow>[] = [
    { key: "name", header: "Class", text: (r) => r.name },
    { key: "att", header: "Attendance", align: "right", text: (r) => r.attendancePct },
    { key: "entries", header: entriesHeader, align: "right", text: (r) => r.attendanceEntries },
    { key: "billed", header: "Fees billed", align: "right", text: (r) => r.feesBilled },
    { key: "paid", header: "Fees paid", align: "right", text: (r) => r.feesPaid },
    { key: "coll", header: "Collected", align: "right", text: (r) => r.feesCollectedPct },
    { key: "bal", header: "Balance", align: "right", text: (r) => r.feesBalance },
    { key: "mean", header: data.latestExam ? `Mean · ${data.latestExam.name}` : "Latest exam mean", align: "right", text: (r) => r.classMean },
    { key: "marked", header: "Learners marked", align: "right", text: (r) => r.learnersMarked },
  ];
  const att = data.attendanceOverall;
  const fee = data.feeOverall;
  return {
    title: "School term report",
    subtitle: `${data.term.name} so far`,
    // nine columns, four of them seven-digit shilling figures: at full size this is wider than A4 and the browser would shrink the whole sheet
    dense: true,
    columns,
    groups: [{
      rows: data.classes.map((c) => classSummaryRow(data, c, country)),
      // one table, so its own closing row lines up under the columns
      totals: [
        "All classes",
        att.total > 0 ? `${pct(att.present, att.total)}%` : "No data",
        att.total.toLocaleString("en-US"),
        formatMoney(fee.billed, country),
        formatMoney(fee.paid, country),
        fee.billed > 0 ? `${pct(fee.paid, fee.billed)}%` : "Not billed",
        formatMoney(Math.max(fee.billed - fee.paid, 0), country),
        "",
        "",
      ],
    }],
    note: data.latestExam
      ? `Attendance and fees are for ${data.term.name} up to today. The class mean is for the latest published exam, ${data.latestExam.name} (out of ${data.latestExam.out_of}).`
      : `Attendance and fees are for ${data.term.name} up to today. No exam has been published yet.`,
  };
}
