import { useState } from "react";
import {
  PAPER_KIND_LABEL, fetchPaperText, loadStudentPapers, onApi, paperStanding, studentCapabilities, studentNow, studentWindow, windowLabel,
  type AttemptRow, type ExamPaperRow, type StudentPaper,
} from "@figbloom/shared";
import { useStudentData } from "../../lib/studentContext";
import { useAsync } from "../../lib/useAsync";
import { privateDocUrl } from "../../lib/uploads";
import { PageHead } from "../../components/ConsoleShell";
import { Cell, DataTable, EmptyState } from "../../components/ui/DataTable";
import { Badge } from "../../components/ui/Badge";
import { useToast } from "../../components/ui/Toast";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { ExamSitting } from "./ExamSitting";
import { PaperDetailView, paperIsOpen } from "./PaperDetailView";

type Tab = "Coming up" | "Done";

/**
 * Exam papers and tests for this learner's class. A read-only paper opens as
 * a PDF or text once it opens; an online one is sat here, against the clock.
 * Scores and feedback appear once the teacher releases them.
 */
export function StudentExams() {
  const { data: student, loading: studentLoading, error: studentError } = useStudentData();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("Coming up");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sitting, setSitting] = useState<{ paper: ExamPaperRow; review?: AttemptRow } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const { data, loading, error } = useAsync(async () => {
    if (!student?.classId) return null;
    return loadStudentPapers(student.classId, student.studentId);
  }, [student?.classId, student?.studentId, reloadKey]);

  const fail = studentError ?? error;
  if (sitting) {
    return (
      <ExamSitting
        paper={sitting.paper}
        review={sitting.review}
        onExit={() => { setSitting(null); setReloadKey((k) => k + 1); }}
      />
    );
  }

  const now = Date.now();
  const views = data ?? [];
  const states = new Map(views.map((v) => [v.paper.id, paperStanding(v, now)]));
  const coming = views.filter((v) => !states.get(v.paper.id)!.done).sort((a, b) => a.paper.opensAt.localeCompare(b.paper.opensAt));
  const done = views.filter((v) => states.get(v.paper.id)!.done);
  const rows = tab === "Done" ? done : coming;
  const selected = rows.find((v) => v.paper.id === selectedId) ?? rows[0] ?? null;

  async function openFile(p: ExamPaperRow) {
    if (!p.filePath) return;
    try { window.open(await privateDocUrl(p.filePath), "_blank", "noopener"); }
    catch (err) { toast(err instanceof Error ? `Could not open the paper: ${err.message}` : "Could not open the paper.", "error"); }
  }

  return (
    <>
      <PageHead eyebrow="Exams & tests" title="Exams & tests" blurb={data ? `${coming.length} coming up or open.` : undefined} />

      <div className="px-7 py-6">
        {fail ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load your exams: {fail.message}
          </p>
        ) : studentLoading || (loading && !data) ? (
          <TableSkeleton rows={6} />
        ) : !student?.classId ? (
          <EmptyState title="No class yet" body="This login is not yet linked to a class. Contact the school office." />
        ) : (
          // On the API build the list and the paper stack on a phone-sized screen; the Supabase page keeps its two fixed columns.
          <div className={onApi() ? "grid grid-cols-1 gap-4 lg:[grid-template-columns:minmax(0,1.5fr)_minmax(0,1fr)]" : "grid gap-4"} style={onApi() ? undefined : { gridTemplateColumns: "minmax(0,1.5fr) minmax(0,1fr)" }}>
            <DataTable
              filters={
                <div className="flex gap-1.5">
                  {(["Coming up", "Done"] as Tab[]).map((t) => (
                    <button
                      key={t}
                      onClick={() => { setTab(t); setSelectedId(null); }}
                      className="rounded-full px-2.5 py-1 text-[11.5px]"
                      style={tab === t ? { background: "#17402A", color: "#fff", fontWeight: 600 } : { background: "#EEF1EE", color: "#5F6B62" }}
                    >
                      {t} {t === "Done" ? done.length : coming.length}
                    </button>
                  ))}
                </div>
              }
              columns={[
                { key: "title", header: "Paper", width: "1.8fr", render: (v: StudentPaper) => <Cell sub={`${PAPER_KIND_LABEL[v.paper.kind]} · ${v.paper.subjectName}`}>{v.paper.title}</Cell> },
                { key: "when", header: "When", width: "1.4fr", render: (v: StudentPaper) => <span className="text-[12px] text-ink-muted">{windowLabel(studentWindow(v), studentNow(v, now))}</span> },
                { key: "state", header: "", align: "right", width: "0.8fr", render: (v: StudentPaper) => <Badge tone={states.get(v.paper.id)!.tone}>{states.get(v.paper.id)!.label}</Badge> },
              ]}
              rows={rows}
              rowKey={(v) => v.paper.id}
              onRowClick={(v) => setSelectedId(v.paper.id)}
              minWidth="520px"
              empty={
                tab === "Done"
                  ? { title: "Nothing here yet", body: studentCapabilities().examScores ? "Papers you've handed in, and results once they're out, appear here." : "Papers you've handed in appear here." }
                  : { title: "No exams coming up", body: "When a teacher posts an exam or a test for your class, it appears here." }
              }
            />

            <section className="h-fit rounded-lg border border-line bg-white p-5">
              {!selected ? (
                <p className="py-8 text-center text-small text-ink-faint">Select a paper to see the details.</p>
              ) : (
                <PaperDetail
                  key={selected.paper.id}
                  view={selected}
                  now={now}
                  onOpenFile={() => void openFile(selected.paper)}
                  onSit={() => setSitting({ paper: selected.paper })}
                  onReview={() => setSitting({ paper: selected.paper, review: selected.result })}
                />
              )}
            </section>
          </div>
        )}
      </div>
    </>
  );
}

function PaperDetail({ view, now, onOpenFile, onSit, onReview }: {
  view: StudentPaper;
  now: number;
  onOpenFile: () => void;
  onSit: () => void;
  onReview: () => void;
}) {
  const { paper } = view;
  const isOpen = paperIsOpen(view, now);
  const { data: text, loading, error } = useAsync(
    () => (paper.mode === "read" && isOpen ? fetchPaperText(paper.id) : Promise.resolve("")),
    [paper.id, paper.mode, isOpen],
  );
  return (
    <PaperDetailView
      view={view} now={now} text={text ?? null} textLoading={loading} textError={error?.message ?? null}
      onOpenFile={onOpenFile} onSit={onSit} onReview={onReview}
    />
  );
}
