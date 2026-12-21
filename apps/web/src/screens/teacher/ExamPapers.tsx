import { useEffect, useMemo, useRef, useState } from "react";
import {
  ExamPaperChangeRefused, PAPER_KIND_LABEL, PAPER_MODE_LABEL, QUESTION_KIND_LABEL, addOption, aiCapabilities, apiPaperFieldChanges, apiPaperFieldsProblem, applyPaperImport, blankQuestion, canAddOption, canManageExamPapers, canRemoveOption, changeQuestionKind,
  createExamPaper, createOnlineExamPaper, deleteExamPaper, examPapersCapabilities,
  fetchClassSizes, fetchExamPapers, fetchHomeworkSubjectsForClass, fetchLinkableExams, fetchMyTeachingPairs, fetchPaperContent, fetchSchoolClassOptions, fetchSchoolSubjectOptions, fetchTeacherClasses,
  fromLocalInput, moveQuestion, onApi, paperStatus, paperWhenLabel, paperWindow, publishProblem, questionsToCheck, removeOption,
  flaggedQuestionsBanner, flaggedQuestionsProblem, saveExamQuestions, savePaperBody, savedPaperPublishProblem,
  setPaperFile, setPaperPublished, toLocalInput, totalPoints, updateExamPaper, updateOnlineExamPaper, validatePaper,
  validateQuestions,
  type ExamPaperRow, type OnlinePaperChanges, type PaperImportDraft, type PaperKind, type PaperMode, type QuestionDraft, type QuestionKind, type ReviewQuestion,
} from "@figbloom/shared";
import { AiPaperImportModal } from "../../components/AiPaperImport";
import { AiQuestionsModal } from "../../components/AiQuestions";
import { useAiStatus } from "../../lib/useAi";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Cell, DataTable, EmptyState, Mono } from "../../components/ui/DataTable";
import { SelectField, TextArea, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useTenantSession } from "../../lib/sessionContext";
import { privateDocUrl, uploadExamPaperFile } from "../../lib/uploads";
import { useAsync } from "../../lib/useAsync";
import { ExamScripts } from "./ExamScripts";
import { LinkField, ModeSwitch, ScheduleFields, colsProps, modeLockNote } from "./PaperFields";
import { confirmDialog } from "../../components/ui/Confirm";

type Option = { id: string; name: string };

/** Where the class and subject pickers come from: a teacher's own assignments, or the whole school for the office. */
interface Scope {
  classes: () => Promise<Option[]>;
  subjectsFor: (classId: string) => Promise<Option[]>;
}

const TEXTAREA = "w-full resize-y rounded-md border border-[#D3DAD5] px-3 py-2.5 font-sans text-body outline-none focus:border-forest";

/**
 * Exam papers and tests (CATs, quizzes) a teacher posts for a class and
 * subject they teach; the school admin sees and can post for every class.
 * Learners either read the paper (a PDF or typed text, answered on paper in
 * the exam room) or sit it online: timed, choice questions marked straight
 * away, written answers marked here under "Scripts".
 */
export function ExamPapers({ admin = false }: { admin?: boolean }) {
  const toast = useToast();
  const { profile, tenant, adminAreas } = useTenantSession();
  const caps = examPapersCapabilities();
  const mayManage = admin || canManageExamPapers(adminAreas, profile.role);
  const canAiDraft = aiCapabilities().aiDrafting;
  const [reloadKey, setReloadKey] = useState(0);
  // importing: open the editor straight onto "Import a paper with Bloom"
  const [editing, setEditing] = useState<{ paper?: ExamPaperRow; importing?: boolean } | null>(null);
  const [scripts, setScripts] = useState<ExamPaperRow | null>(null);
  const reload = () => setReloadKey((k) => k + 1);
  const aiStatus = useAiStatus(canAiDraft);

  const scope: Scope = useMemo(() => admin
    ? {
        classes: () => fetchSchoolClassOptions(tenant.id),
        subjectsFor: () => fetchSchoolSubjectOptions(tenant.id),
      }
    : {
        classes: () => fetchTeacherClasses(profile.id),
        subjectsFor: (classId: string) => fetchHomeworkSubjectsForClass(profile.id, classId),
      }, [admin, tenant.id, profile.id]);

  const { data: classes } = useAsync(() => (mayManage ? scope.classes() : Promise.resolve([])), [scope, mayManage]);
  const { data, loading, error } = useAsync(async () => {
    if (!mayManage) return { papers: [] as ExamPaperRow[], sizes: {} as Record<string, number> };
    const [all, pairs] = await Promise.all([fetchExamPapers(tenant.id), admin ? Promise.resolve(null) : fetchMyTeachingPairs(profile.id)]);
    const papers = pairs ? all.filter((p) => pairs.has(`${p.classId}:${p.subjectId}`)) : all;
    const sizes = caps.scripts ? await fetchClassSizes([...new Set(papers.map((p) => p.classId))]) : {};
    return { papers, sizes };
  }, [tenant.id, profile.id, admin, mayManage, caps.scripts, reloadKey]);

  const papers = data?.papers ?? [];
  const sizes = data?.sizes ?? {};
  const now = Date.now();

  async function togglePublish(p: ExamPaperRow) {
    try {
      if (!p.publishedAt) {
        const problem = await savedPaperPublishProblem(p);
        if (problem) { toast(problem, "error"); return; }
      } else if (!(await confirmDialog({ title: `Unpublish "${p.title}"?`, body: `${p.className} won't see it any more.`, confirmLabel: "Unpublish" }))) return;
      await setPaperPublished(p.id, !p.publishedAt);
      toast(p.publishedAt ? "Paper unpublished" : `Published. ${p.className} can see it now.`);
      reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not change that.", "error");
    }
  }

  /** Supabase deletes a paper nobody has started. On the API build "Delete" is Archive: the paper is kept and hidden (owner decision N10). */
  async function remove(p: ExamPaperRow) {
    const archive = onApi();
    const confirmed = await confirmDialog({
      title: `${archive ? "Archive" : "Delete"} "${p.title}" for ${p.className}?`,
      body: archive
        ? "The paper is kept, but it leaves the lists for the school, teachers and learners, and can't be published, changed or sat again. It can't be restored from here. A learner who is already part-way through it can still finish."
        : undefined,
      confirmLabel: archive ? "Archive" : "Delete",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await deleteExamPaper(p.id);
      toast(archive ? "Paper archived" : "Paper deleted");
      reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : archive ? "Could not archive the paper." : "Could not delete the paper.", "error");
    }
  }

  return (
    <>
      <PageHead
        eyebrow={admin ? "Exams" : "Exams & tests"}
        title={admin ? "Exam papers" : "Exams & tests"}
        blurb={admin
          ? (caps.oneStepCreate
              ? "Online exam papers posted in the school for a class and subject. Learners see a paper only after you publish it."
              : "Every exam paper and test posted in the school. Learners read a paper, or sit it online and get it marked here.")
          : (caps.oneStepCreate
              ? "Online exam papers for a class and subject you teach. Learners see a paper only after you publish it."
              : "Post an exam paper or a test for a class and subject you teach. Learners read it, or sit it online and you mark it here.")}
        actions={mayManage
          ? (
            <>
              {canAiDraft && aiStatus?.aiEnabled && <Button disabled={!classes?.length} onClick={() => setEditing({ importing: true })}>Import a paper</Button>}
              <Button variant="accent" disabled={!classes?.length} onClick={() => setEditing({})}>New paper</Button>
            </>
          )
          : undefined}
      />

      <div className="px-7 py-6">
        {!mayManage ? (
          <div className="rounded-lg border border-line bg-white">
            <EmptyState
              title="Teachers can't post exam papers here yet."
              body="On the new system only the school office and the teachers of a class and subject can view or post online exam papers. Ask the school office."
            />
          </div>
        ) : error ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load the papers: {error.message}
          </p>
        ) : loading && !data ? (
          <TableSkeleton rows={4} />
        ) : classes && classes.length === 0 ? (
          <div className="rounded-lg border border-line bg-white">
            <EmptyState title="No classes yet" body={admin ? "Add classes first under Classes." : "You aren't assigned to any classes yet. Ask the school admin to add you to a class."} />
          </div>
        ) : papers.length === 0 ? (
          <div className="rounded-lg border border-line bg-white">
            <EmptyState
              title="No papers yet"
              body={caps.oneStepCreate
                ? "Create an online exam paper for a class and subject. It stays a draft, seen only by staff, until you publish it."
                : "Post an exam paper or a test. It stays a draft, seen only by staff, until you publish it."}
              action={<Button variant="accent" onClick={() => setEditing({})}>New paper</Button>}
            />
          </div>
        ) : (
          <DataTable
            title="Papers"
            columns={[
              { key: "title", header: "Paper", width: "1.8fr", render: (p: ExamPaperRow) => (
                <Cell
                  sub={caps.scheduling
                    ? `${PAPER_KIND_LABEL[p.kind]} · ${PAPER_MODE_LABEL[p.mode]}${p.durationMinutes ? ` · ${p.durationMinutes} min` : ""}`
                    : `Online paper${p.maxScore ? ` · ${p.maxScore} marks` : ""}${p.questionCount > 0 ? ` · ${p.questionCount} question${p.questionCount === 1 ? "" : "s"}` : ""}`}
                >
                  {p.title}
                </Cell>
              ) },
              { key: "class", header: "Class · subject", width: "1.1fr", render: (p: ExamPaperRow) => <Cell sub={p.subjectName}>{p.className}</Cell> },
              { key: "when", header: caps.scheduling ? "When" : "Created", width: "1.6fr", render: (p: ExamPaperRow) => (
                <span className="text-[12.5px] text-ink-muted">
                  {caps.scheduling ? paperWhenLabel(p, now) : new Date(p.opensAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                </span>
              ) },
              ...((caps.scheduling || caps.draftWorkflow)
                ? [{ key: "state", header: "Status", width: "0.9fr", render: (p: ExamPaperRow) => <PaperBadge paper={p} now={now} /> }]
                : []),
              ...(caps.scripts
                ? [{ key: "sat", header: "Sat", align: "right" as const, width: "0.6fr", render: (p: ExamPaperRow) => (
                    <Mono>{p.mode === "online" ? `${Math.min(p.attemptCount, sizes[p.classId] ?? p.attemptCount)} of ${sizes[p.classId] ?? "?"}` : "—"}</Mono>
                  ) }]
                : []),
              ...((caps.scripts || caps.editPaper || caps.draftWorkflow || caps.deletePaper)
                ? [{ key: "actions", header: "", align: "right" as const, width: "2fr", render: (p: ExamPaperRow) => (
                    <div className="flex flex-wrap justify-end gap-2">
                      {caps.scripts && p.mode === "online" && p.publishedAt && <Button onClick={() => setScripts(p)}>Scripts</Button>}
                      {caps.editPaper && <Button onClick={() => setEditing({ paper: p })}>Edit</Button>}
                      {caps.draftWorkflow && (!p.publishedAt || caps.unpublishPaper) && <Button onClick={() => void togglePublish(p)}>{p.publishedAt ? "Unpublish" : "Publish"}</Button>}
                      {caps.deletePaper && (onApi() || p.attemptCount === 0) && <Button onClick={() => void remove(p)}>{onApi() ? "Archive" : "Delete"}</Button>}
                    </div>
                  ) }]
                : []),
            ]}
            rows={papers}
            rowKey={(p) => p.id}
            minWidth={caps.scripts || caps.draftWorkflow ? "980px" : "680px"}
            empty={{ title: "No papers yet", body: "Post the first one." }}
          />
        )}
      </div>

      {editing && (
        <PaperEditor
          paper={editing.paper}
          startImport={editing.importing}
          classes={classes ?? []}
          scope={scope}
          onClose={() => setEditing(null)}
          onSaved={(msg, tone) => { toast(msg, tone); setEditing(null); reload(); }}
        />
      )}
      {scripts && <ExamScripts paper={scripts} onClose={() => setScripts(null)} onChanged={reload} />}
    </>
  );
}

function PaperBadge({ paper, now }: { paper: ExamPaperRow; now: number }) {
  const { label, tone } = paperStatus(paper, now);
  return <Badge tone={tone}>{label}</Badge>;
}

/** Tomorrow 08:00 on this device, as a `datetime-local` value: a sensible default opening time. */
function tomorrowMorning(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(8, 0, 0, 0);
  return toLocalInput(d.toISOString());
}

function PaperEditor({ paper, startImport = false, classes, scope, onClose, onSaved }: {
  paper?: ExamPaperRow;
  startImport?: boolean;
  classes: Option[];
  scope: Scope;
  onClose: () => void;
  onSaved: (message: string, tone?: "error") => void;
}) {
  const { tenant } = useTenantSession();
  const caps = examPapersCapabilities();
  // API build: the class and subject of a saved paper cannot be changed (PATCH takes the title, total marks and questions only).
  const fixedPlace = !!paper && onApi();
  // The API does not say whether anyone has started a paper (no attempt count on its reads), so it is learnt from the 409 it answers
  // when the total marks or questions are changed: from then on those controls stay locked in this editor.
  const [startedOnApi, setStartedOnApi] = useState(false);
  // API edit only: replace every question with a new set (the saved questions cannot be read back, so they are replaced, not edited).
  const [replacing, setReplacing] = useState(false);
  const locked = (paper?.attemptCount ?? 0) > 0 || startedOnApi;
  const [kind, setKind] = useState<PaperKind>(paper?.kind ?? "exam");
  const [title, setTitle] = useState(paper?.title ?? "");
  const [instructions, setInstructions] = useState(paper?.instructions ?? "");
  const [classId, setClassId] = useState(paper?.classId ?? classes[0]?.id ?? "");
  const [subjectId, setSubjectId] = useState(paper?.subjectId ?? "");
  const [examId, setExamId] = useState(paper?.examId ?? "");
  const [mode, setMode] = useState<PaperMode>(paper?.mode ?? "online");
  const [body, setBody] = useState("");
  // API build: a paper never given an opening time opens when it is published, so the field starts empty (a new paper too).
  const [opensAt, setOpensAt] = useState(paper ? (paper.opensWhenPublished ? "" : toLocalInput(paper.opensAt)) : onApi() ? "" : tomorrowMorning());
  const [closesAt, setClosesAt] = useState(toLocalInput(paper?.closesAt ?? null));
  const [duration, setDuration] = useState(paper?.durationMinutes ? String(paper.durationMinutes) : paper ? "" : "60");
  const [maxScore, setMaxScore] = useState(paper?.maxScore ? String(paper.maxScore) : "100");
  const [file, setFile] = useState<File | null>(null);
  const [removeFile, setRemoveFile] = useState(false);
  const [questions, setQuestions] = useState<ReviewQuestion[]>([]);
  // What Bloom said about an imported paper as a whole (missing pages, totals that don't add up).
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // Set once a new paper is created, so a retry after a later step fails updates it rather than creating a second one.
  const createdId = useRef<string | null>(null);

  // The typed text of a read-only paper comes from its own read (no list carries it). On the API build that read gives the text only: the
  // questions of a saved paper are never sent to staff, so the edit form replaces them or leaves them (exam-papers-9).
  const readsBody = !!paper && caps.editPaper && (!fixedPlace || (paper.mode === "read" && paper.hasBody === true));
  const { data: content, loading: contentLoading, error: contentError } = useAsync(
    () => (readsBody && paper ? fetchPaperContent(paper.id) : Promise.resolve({ body: "", questions: [] })),
    [paper?.id, readsBody],
  );
  // The paper's text as saved, to tell on Save whether it was edited (API build).
  const savedBody = useRef("");
  useEffect(() => {
    if (!content) return;
    savedBody.current = content.body;
    setBody(content.body);
    setQuestions(content.questions);
  }, [content]);

  // On the API build the exams on offer depend on the paper's class and subject; Supabase lists the term's exams whatever they are.
  const examClassId = onApi() ? classId : "";
  const examSubjectId = onApi() ? subjectId : "";
  const { data: exams, loading: examsLoading } = useAsync(
    () => (caps.examLink ? fetchLinkableExams(tenant.id, examClassId, examSubjectId) : Promise.resolve([])),
    [tenant.id, caps.examLink, examClassId, examSubjectId],
  );
  // A new API paper's exam belonged to the class and subject chosen before: changing either clears it.
  useEffect(() => {
    if (!paper && onApi()) setExamId("");
  }, [paper, classId, subjectId]);

  const { data: subjectList } = useAsync(
    async () => ({ classId, list: classId ? await scope.subjectsFor(classId) : [] }),
    [classId, scope],
  );
  const subjects = useMemo(() => (subjectList?.classId === classId ? subjectList.list : null), [subjectList, classId]);
  useEffect(() => {
    if (!subjects || fixedPlace) return;
    if (!subjects.some((s) => s.id === subjectId)) setSubjectId(subjects[0]?.id ?? "");
  }, [subjects, subjectId, fixedPlace]);

  const hasFile = !!file || (!!paper?.fileName && !removeFile);
  const toCheck = questionsToCheck(questions);

  /** Bloom's paper into the editor: its questions, and its title, instructions and time where these are still empty. */
  function applyImport(draft: PaperImportDraft, replace: boolean) {
    const next = applyPaperImport({ title, instructions, duration, questions, isNew: !paper }, draft, replace);
    setQuestions(next.questions);
    setTitle(next.title);
    setInstructions(next.instructions);
    setDuration(next.duration);
    setImportWarnings(next.warnings);
  }

  async function save(publish: boolean) {
    const checked = validatePaper({
      kind, title, instructions, classId, subjectId, examId: examId || null, mode, body,
      opensAt: fromLocalInput(opensAt) ?? "", closesAt: fromLocalInput(closesAt),
      durationMinutes: mode === "online" && duration.trim() ? Number(duration) : null,
    }, { hasFile });
    if (!checked.ok) { setError(checked.message); return; }
    let qs: QuestionDraft[] = questions;
    if (mode === "online" && !locked) {
      const q = validateQuestions(questions);
      if (!q.ok) { setError(q.message); return; }
      qs = q.value;
    }
    if (publish && mode === "online" && toCheck) {
      setError(flaggedQuestionsProblem(toCheck));
      return;
    }
    if (publish) {
      const problem = publishProblem({ mode, hasContent: hasFile || !!checked.value.body, questionCount: qs.length });
      if (problem) { setError(problem); return; }
    }

    setSaving(true);
    setError("");
    try {
      let id = paper?.id ?? createdId.current;
      if (id) await updateExamPaper(id, checked.value);
      else id = createdId.current = await createExamPaper(tenant.id, checked.value);
      await savePaperBody(id, checked.value.body);
      if (file) await setPaperFile(id, await uploadExamPaperFile({ tenantId: tenant.id, paperId: id, file }));
      else if (removeFile) await setPaperFile(id, null);
      if (mode === "online" && !locked) await saveExamQuestions(id, qs);
      if (publish && !paper?.publishedAt) await setPaperPublished(id, true);
      onSaved(publish ? `Published. Learners in the class can see it${paperWindow(checked.value, Date.now()) === "upcoming" ? " and when it opens" : ""}.` : "Paper saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
      setSaving(false);
    }
  }

  /** The window and time allowed as the API takes them (ISO times, null when empty), or the sentence saying one is not a real time. */
  function apiWindow(): { opensAt: string | null; closesAt: string | null; durationMinutes: number | null } | string {
    const opens = fromLocalInput(opensAt);
    const closes = fromLocalInput(closesAt);
    if (opensAt && !opens) return "Pick a real opening time.";
    if (closesAt && !closes) return "Pick a real closing time.";
    return { opensAt: opens, closesAt: closes, durationMinutes: mode === "online" && duration.trim() ? Number(duration) : null };
  }

  /**
   * The API build makes the paper in one call (every field of it, including a read-only paper's text, the window, the time allowed and
   * the exam it counts towards), then publishes it if asked. A failed publish closes the editor (saving again would make a second paper)
   * and points to the Publish button in the list.
   */
  async function saveApi(publish: boolean) {
    const cleanTitle = title.trim().replace(/\s+/g, " ");
    if (!classId) { setError("Pick the class."); return; }
    if (!subjectId) { setError("Pick the subject."); return; }
    if (!cleanTitle) { setError("Give the paper a title, e.g. Mid-term Mathematics Paper 1."); return; }
    const win = apiWindow();
    if (typeof win === "string") { setError(win); return; }
    // A read-only paper has no online questions: any left in the builder (typed before switching) are not saved.
    let qs: QuestionDraft[] = [];
    if (mode === "online" && questions.length > 0) {
      const q = validateQuestions(questions);
      if (!q.ok) { setError(q.message); return; }
      qs = q.value;
    } else {
      const score = Number(maxScore);
      if (!Number.isFinite(score) || score <= 0 || score > 10000) {
        setError("Total marks must be greater than 0 and at most 10000.");
        return;
      }
    }
    const problem = apiPaperFieldsProblem({ mode, instructions, body: mode === "read" ? body : "", ...win, questionCount: qs.length });
    if (problem) { setError(problem); return; }
    if (publish) {
      // A learner's Exams page leaves out an online paper with no questions, so publishing one would show them nothing.
      const publishIssue = publishProblem({ mode, hasContent: mode === "read" && !!body.trim(), questionCount: qs.length });
      if (publishIssue) { setError(publishIssue); return; }
    }
    setSaving(true);
    setError("");
    let id: string;
    try {
      id = await createOnlineExamPaper(tenant.id, {
        classId,
        subjectId,
        title: cleanTitle,
        maxScore: qs.length > 0 ? totalPoints(qs) : Number(maxScore),
        questions: qs,
        kind,
        mode,
        instructions,
        body: mode === "read" ? body : "",
        ...win,
        examId: examId || null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the paper.");
      setSaving(false);
      return;
    }
    if (!publish) {
      onSaved("Draft saved. Learners can't see it until you publish it.");
      return;
    }
    try {
      await setPaperPublished(id, true);
      onSaved(`Published. Learners in the class can see it${win.opensAt && Date.parse(win.opensAt) > Date.now() ? " and when it opens" : ""}.`);
    } catch (err) {
      onSaved(`The paper was saved as a draft but not published: ${err instanceof Error ? err.message : "something went wrong"}. Press Publish in the list to try again.`, "error");
    }
  }

  /**
   * Saves a paper that is already on the API: only what changed is sent (title, total marks, a whole new set of questions, and the
   * instructions, kind, mode, text, window, time allowed and exam link). If a learner has started the paper the API refuses the marks,
   * the questions and a change of mode, and this editor locks them and says so; everything else can still be saved (nothing in a refused
   * request is kept, so it is saved by pressing Save changes again).
   */
  async function saveApiEdit() {
    if (!paper) return;
    const cleanTitle = title.trim().replace(/\s+/g, " ");
    if (!cleanTitle) { setError("Give the paper a title, e.g. Mid-term Mathematics Paper 1."); return; }
    const win = apiWindow();
    if (typeof win === "string") { setError(win); return; }
    const problem = apiPaperFieldsProblem({ mode, instructions, body: mode === "read" ? body : "", ...win, questionCount: 0 });
    if (problem) { setError(problem); return; }
    const changes: OnlinePaperChanges = apiPaperFieldChanges(paper, savedBody.current, {
      kind, mode, instructions, body: mode === "read" ? body : "", ...win, examId: examId || null,
    });
    if (cleanTitle !== paper.title) changes.title = cleanTitle;
    if (mode === "read") {
      // A read-only paper has no questions; its total marks are what it is marked out of.
      if (!locked && maxScore.trim() !== "" && Number(maxScore) !== paper.maxScore) {
        const score = Number(maxScore);
        if (!Number.isFinite(score) || score <= 0 || score > 10000) { setError("Total marks must be greater than 0 and at most 10000."); return; }
        changes.maxScore = score;
      }
    } else if (replacing && !locked) {
      if (questions.length === 0) { setError(paper.mode === "read" ? "Add at least one question: a paper sat online needs questions." : "Add at least one question, or choose Keep the current questions."); return; }
      const q = validateQuestions(questions);
      if (!q.ok) { setError(q.message); return; }
      changes.questions = q.value;
      delete changes.clearQuestions;
    } else if (!locked && maxScore.trim() !== "" && Number(maxScore) !== paper.maxScore) {
      const score = Number(maxScore);
      if (!Number.isFinite(score) || score <= 0 || score > 10000) { setError("Total marks must be greater than 0 and at most 10000."); return; }
      changes.maxScore = score;
    }
    if (Object.keys(changes).length === 0) { onSaved("No changes to save."); return; }
    setSaving(true);
    setError("");
    try {
      await updateOnlineExamPaper(paper.id, changes);
      onSaved(changes.questions ? "Paper saved. Its questions were replaced." : "Paper saved");
    } catch (err) {
      if (err instanceof ExamPaperChangeRefused && err.reason === "started") {
        setStartedOnApi(true);
        setReplacing(false);
        setQuestions([]);
        setMaxScore(paper.maxScore ? String(paper.maxScore) : "");
        setMode(paper.mode);
        // What the refused request also carried is not kept: the rest has to be saved by pressing Save changes again.
        const refusedKeys = ["maxScore", "questions", "mode", "clearQuestions"];
        const kept = Object.keys(changes).filter((k) => !refusedKeys.includes(k) && !(changes.mode !== undefined && (k === "body" || k === "durationMinutes")));
        setError(`${err.message}${kept.length === 1 && kept[0] === "title" ? " Your new title hasn't been saved yet: press Save changes to keep it." : kept.length > 0 ? " Your other changes haven't been saved yet: press Save changes to keep them." : ""}`);
      } else {
        setError(err instanceof Error ? err.message : "Could not save.");
      }
      setSaving(false);
    }
  }

  async function openFile() {
    if (!paper?.filePath) return;
    try { window.open(await privateDocUrl(paper.filePath), "_blank", "noopener"); }
    catch (err) { setError(err instanceof Error ? err.message : "Could not open the file."); }
  }

  const noSubjects = !fixedPlace && subjects !== null && subjects.length === 0;
  const published = !!paper?.publishedAt;
  // A saved API paper keeps its own class and subject in the (disabled) pickers even if they are not in the lists any more.
  const withOwn = (list: Option[], id: string, name: string) => (list.some((o) => o.id === id) ? list : [{ id, name }, ...list]);
  const classOptions = fixedPlace && paper ? withOwn(classes, paper.classId, paper.className) : classes;
  const subjectOptions = fixedPlace && paper ? withOwn(subjects ?? [], paper.subjectId, paper.subjectName) : (subjects ?? []);

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={PAPER_KIND_LABEL[kind]}
      title={paper ? "Edit paper" : "New paper"}
      blurb={locked
        ? (fixedPlace
            ? "A learner has already started this paper, so its total marks, questions and whether it is sat online or read only are fixed. You can still change the title, instructions, times and the exam it counts towards."
            : "Learners have already started this paper, so its class, subject, type and questions are fixed. You can still change the title, instructions and times.")
        : fixedPlace
          ? "Its class and subject are fixed once saved. Until a learner starts the paper you can change everything else; after that, the total marks, questions and whether it is sat online or read only are fixed."
          : caps.oneStepCreate
            ? (caps.editPaper
                ? "You can change the paper later. Its total marks, questions and whether it is sat online or read only are fixed once a learner starts it."
                : "A paper can't be changed or removed once it is created, so check the questions first.")
            : undefined}
      footNote={mode === "online" && questions.length ? `${questions.length} question${questions.length === 1 ? "" : "s"} · ${totalPoints(questions)} marks` : undefined}
      width={820}
      actions={
        caps.oneStepCreate && fixedPlace ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="accent" disabled={saving || contentLoading || !!contentError} onClick={() => void saveApiEdit()}>{saving ? "Saving…" : "Save changes"}</Button>
          </>
        ) : caps.oneStepCreate ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button disabled={saving || noSubjects} onClick={() => void saveApi(false)}>{saving ? "Saving…" : "Save draft"}</Button>
            <Button variant="accent" disabled={saving || noSubjects} onClick={() => void saveApi(true)}>Save and publish</Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button disabled={saving || noSubjects || contentLoading} onClick={() => void save(false)}>{saving ? "Saving…" : published ? "Save changes" : "Save draft"}</Button>
            {!published && <Button variant="accent" disabled={saving || noSubjects || contentLoading} onClick={() => void save(true)}>Save and publish</Button>}
          </>
        )
      }
    >
      <div className="grid gap-3.5">
        <div {...colsProps(caps.scheduling ? "1fr 1fr 1fr" : "1fr 1fr", onApi())}>
          {caps.scheduling && (
            <SelectField id="ep-kind" label="Type" value={kind} onChange={(e) => setKind(e.target.value as PaperKind)}
              options={(Object.keys(PAPER_KIND_LABEL) as PaperKind[]).map((k) => ({ value: k, label: PAPER_KIND_LABEL[k] }))} />
          )}
          <SelectField id="ep-class" label="Class" value={classId} disabled={locked || fixedPlace} onChange={(e) => setClassId(e.target.value)}
            options={classOptions.map((c) => ({ value: c.id, label: c.name }))}
            hint={fixedPlace ? "Fixed once the paper is saved." : undefined} />
          <SelectField id="ep-subject" label="Subject" value={subjectId} disabled={locked || fixedPlace} onChange={(e) => setSubjectId(e.target.value)}
            options={subjectOptions.map((s) => ({ value: s.id, label: s.name }))}
            hint={noSubjects ? "No subjects are set up yet." : fixedPlace ? "Fixed once the paper is saved. Archive it and make a new one if it is for the wrong class." : undefined} />
        </div>
        <TextField id="ep-title" label="Title" placeholder="e.g. Mid-term Mathematics Paper 1" value={title} onChange={(e) => setTitle(e.target.value)} />
        {caps.scheduling && (
          <TextArea id="ep-instructions" label="Instructions (optional)" placeholder="e.g. Answer all questions in Section A and any two in Section B." value={instructions} onChange={(e) => setInstructions(e.target.value)} />
        )}

        {caps.readMode && (
          <ModeSwitch
            mode={mode}
            api={onApi()}
            locked={locked}
            note={onApi() ? modeLockNote({ saved: !!paper, published, locked }) : undefined}
            onChange={(m) => {
              setMode(m);
              // A saved read-only paper has no questions to keep: switching it to online goes straight to the question builder.
              if (fixedPlace && paper) {
                setReplacing(m === "online" && paper.mode === "read");
                if (m === paper.mode) setQuestions([]);
              }
            }}
          />
        )}
        {fixedPlace && paper && mode !== paper.mode && !locked && (
          <p role="status" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3.5 py-2.5 text-[12.5px] leading-snug text-warn-ink">
            {mode === "read"
              ? "Saving will remove this paper's online questions and its time allowed. You will type the paper in below."
              : "Saving will remove the typed paper. Add the questions below, and a time allowed if you want one."}
          </p>
        )}

        {caps.scheduling && (
          <ScheduleFields
            mode={mode} api={onApi()} opensAt={opensAt} closesAt={closesAt} duration={duration}
            onOpens={setOpensAt} onCloses={setClosesAt} onDuration={setDuration}
          />
        )}

        {caps.examLink && (
          <LinkField examId={examId} onChange={setExamId} exams={exams ?? undefined} mode={mode} api={onApi()} loading={examsLoading} />
        )}

        {caps.oneStepCreate && (fixedPlace ? !replacing : mode === "read" || questions.length === 0) && (
          <TextField
            id="ep-max-score"
            label="Total marks"
            type="number"
            min={1}
            max={10000}
            value={maxScore}
            disabled={locked}
            onChange={(e) => setMaxScore(e.target.value)}
            hint={mode === "read"
              ? (locked ? "Fixed: a learner has started this paper." : "What the paper is marked out of. You mark it on paper, so this is only for the record.")
              : fixedPlace
                ? (locked
                  ? "Fixed: a learner has started this paper."
                  : "Changing this does not change the marks of the questions already on the paper.")
                : "Used when creating an online paper without inline questions, or add questions below."}
          />
        )}

        {(caps.fileAttachments || (caps.readMode && mode === "read")) && (
          <div className="rounded-lg border border-line-soft bg-page px-3.5 py-3">
            <div className="text-small font-semibold">{mode === "read" ? "The paper" : "Reference sheet (optional)"}</div>
            <p className="mt-0.5 text-[11.5px] text-ink-faint">
              {mode === "read"
                ? (caps.fileAttachments
                    ? "Upload it as a PDF, type it in below, or both. Learners can open it from when the paper opens."
                    : "Type the paper in below. Learners can read it on screen from when the paper opens, and answer on paper. A PDF can't be uploaded on the new system yet.")
                : "A formula sheet, map or passage learners can open while they sit the paper."}
            </p>
            {caps.fileAttachments && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
                <input type="file" accept="application/pdf,image/*" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setRemoveFile(false); }} className="text-[12.5px]" />
                {paper?.fileName && !file && !removeFile && (
                  <>
                    <button type="button" className="text-[12.5px] font-semibold text-forest underline" onClick={() => void openFile()}>{paper.fileName}</button>
                    <Button onClick={() => setRemoveFile(true)}>Remove</Button>
                  </>
                )}
              </div>
            )}
            {mode === "read" && (
              <>
                <textarea
                  aria-label="Type the paper"
                  className={`${TEXTAREA} ${caps.fileAttachments ? "mt-3" : "mt-2.5"}`}
                  rows={caps.fileAttachments ? 8 : 12}
                  placeholder={caps.fileAttachments ? "Or type the paper here." : "Type the paper here."}
                  value={body}
                  disabled={contentLoading}
                  onChange={(e) => setBody(e.target.value)}
                />
                {!caps.fileAttachments && (
                  <p className="mt-1 text-[11.5px] text-ink-faint" aria-live="polite">
                    {contentLoading ? "Loading the paper…" : `${body.trim().length.toLocaleString("en-GB")} of 50,000 characters`}
                  </p>
                )}
                {contentError && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-snug text-warn-ink"><span aria-hidden>✕</span>Could not load the paper's text: {contentError.message}</p>
                )}
              </>
            )}
          </div>
        )}

        {mode === "online" && fixedPlace && !replacing && (
          <div className="rounded-lg border border-line-soft bg-page px-3.5 py-3">
            <div className="text-small font-semibold">Questions</div>
            <p className="mt-0.5 text-[12.5px] leading-snug text-ink-muted">
              {locked
                ? "A learner has already started this paper, so its questions are fixed."
                : "The questions already on this paper can't be shown here, so they can't be changed one at a time. You can replace all of them with a new set."}
              {!locked && published ? " This paper is published, so a learner may already have started it. If one has, its questions can't be changed." : ""}
            </p>
            {!locked && <div className="mt-2.5"><Button onClick={() => setReplacing(true)}>Replace the questions</Button></div>}
          </div>
        )}
        {mode === "online" && fixedPlace && replacing && !locked && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3.5 py-2.5 text-[12.5px] leading-snug text-warn-ink">
            <span>{paper?.mode === "read" ? "These questions will make up the paper when you save. The total marks are set from their marks." : "These questions will replace every question on the paper when you save. The total marks are set from their marks."}</span>
            {paper?.mode !== "read" && <Button onClick={() => { setReplacing(false); setQuestions([]); }}>Keep the current questions</Button>}
          </div>
        )}
        {mode === "online" && (!fixedPlace || (replacing && !locked)) && (
          contentLoading ? <TableSkeleton rows={2} /> : (
            <QuestionBuilder
              questions={questions}
              onChange={setQuestions}
              locked={locked}
              startImport={startImport}
              onImport={applyImport}
              importWarnings={importWarnings}
              ai={{
                subject: subjects?.find((s) => s.id === subjectId)?.name ?? "",
                className: classes.find((c) => c.id === classId)?.name ?? "",
                kind,
              }}
            />
          )
        )}

        {error && (
          <p className="flex items-start gap-1.5 text-[12px] leading-snug text-warn-ink"><span aria-hidden>✕</span>{error}</p>
        )}
      </div>
    </Modal>
  );
}

function QuestionBuilder({ questions, onChange, locked, ai, startImport, onImport, importWarnings }: {
  questions: ReviewQuestion[];
  onChange: (q: ReviewQuestion[]) => void;
  locked: boolean;
  /** What the AI needs to draft questions for this paper. */
  ai: { subject: string; className: string; kind: PaperKind };
  startImport: boolean;
  onImport: (draft: PaperImportDraft, replace: boolean) => void;
  importWarnings: string[];
}) {
  const caps = examPapersCapabilities();
  const canAiDraft = aiCapabilities().aiDrafting;
  const aiStatus = useAiStatus(canAiDraft);
  const allowedKinds: QuestionKind[] = caps.writtenQuestions ? (Object.keys(QUESTION_KIND_LABEL) as QuestionKind[]) : ["choice"];
  const [drafting, setDrafting] = useState(false);
  const [importing, setImporting] = useState(startImport && !locked);
  const toCheck = questionsToCheck(questions);
  const set = (i: number, patch: Partial<ReviewQuestion>) => onChange(questions.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const move = (i: number, by: number) => onChange(moveQuestion(questions, i, by));
  const changeKind = (i: number, kind: QuestionKind) => onChange(questions.map((q, j) => (j === i ? changeQuestionKind(q, kind) : q)));
  const withQuestion = (i: number, change: (q: ReviewQuestion) => ReviewQuestion) => onChange(questions.map((q, j) => (j === i ? change(q) : q)));

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between">
        <div className="text-small font-semibold">Questions</div>
        <div className="text-[11.5px] text-ink-faint">{totalPoints(questions)} marks in total</div>
      </div>
      {(importWarnings.length > 0 || toCheck > 0) && (
        <div role="status" className="mb-3 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3.5 py-2.5 text-[12.5px] leading-snug text-warn-ink">
          {toCheck > 0 && (
            <p className="font-semibold">{flaggedQuestionsBanner(toCheck)}</p>
          )}
          {importWarnings.length > 0 && (
            <ul className="mt-1 list-disc pl-5">{importWarnings.map((w, k) => <li key={k}>{w}</li>)}</ul>
          )}
        </div>
      )}
      <fieldset disabled={locked} className="grid gap-3">
        {questions.map((q, i) => (
          <div key={i} className={`rounded-lg border bg-white p-3.5 ${q.check?.length ? "border-warn-ink/50" : "border-line"}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-micro tracking-[0.1em] text-ink-faint">Q{i + 1}</span>
              {allowedKinds.length > 1 ? (
                <select
                  aria-label={`Question ${i + 1} type`}
                  className="rounded-md border border-[#D3DAD5] bg-white px-2 py-1.5 text-[12.5px]"
                  value={q.kind}
                  onChange={(e) => changeKind(i, e.target.value as QuestionKind)}
                >
                  {allowedKinds.map((k) => <option key={k} value={k}>{QUESTION_KIND_LABEL[k]}</option>)}
                </select>
              ) : (
                <span className="text-[12.5px] text-ink-muted">{QUESTION_KIND_LABEL[q.kind]}</span>
              )}
              <label className="flex items-center gap-1.5 text-[12.5px] text-ink-muted">
                <input
                  type="number" min={1} max={100} aria-label={`Question ${i + 1} marks`}
                  className="w-16 rounded-md border border-[#D3DAD5] px-2 py-1.5 text-[12.5px]"
                  value={Number.isNaN(q.points) ? "" : q.points}
                  onChange={(e) => set(i, { points: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
                />
                marks
              </label>
              <span className="flex-1" />
              {!locked && (
                <>
                  <Button disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">↑</Button>
                  <Button disabled={i === questions.length - 1} onClick={() => move(i, 1)} aria-label="Move down">↓</Button>
                  <Button onClick={() => onChange(questions.filter((_, j) => j !== i))}>Remove</Button>
                </>
              )}
            </div>
            <textarea
              aria-label={`Question ${i + 1}`}
              className={`${TEXTAREA} mt-2.5`}
              rows={q.kind === "long" ? 3 : 2}
              maxLength={caps.promptMaxChars}
              placeholder="Write the question"
              value={q.prompt}
              onChange={(e) => set(i, { prompt: e.target.value })}
            />
            {q.check?.length ? (
              <div className="mt-2 flex items-start gap-3 rounded-md bg-warn-ink/5 px-2.5 py-2 text-[12px] leading-snug text-warn-ink">
                <ul className="flex-1 list-disc pl-4" aria-label={`Question ${i + 1}: check this`}>
                  {q.check.map((c, k) => <li key={k}>{c}</li>)}
                </ul>
                {!locked && <Button onClick={() => set(i, { check: undefined })}>Looks right</Button>}
              </div>
            ) : null}
            {q.kind === "choice" ? (
              <div className="mt-2.5 grid gap-1.5">
                {q.options.map((o, k) => (
                  <div key={k} className="flex items-center gap-2">
                    <input
                      type="radio" name={`q${i}-correct`} aria-label={`Option ${k + 1} is correct`}
                      checked={q.correctOption === k} onChange={() => set(i, { correctOption: k })}
                    />
                    <input
                      aria-label={`Option ${k + 1}`}
                      className="flex-1 rounded-md border border-[#D3DAD5] px-2.5 py-1.5 text-[13px]"
                      placeholder={`Option ${String.fromCharCode(65 + k)}`}
                      value={o}
                      onChange={(e) => set(i, { options: q.options.map((x, j) => (j === k ? e.target.value : x)) })}
                    />
                    {!locked && canRemoveOption(q) && (
                      <button
                        type="button" className="px-1.5 text-[12px] text-ink-faint hover:text-ink" aria-label={`Remove option ${k + 1}`}
                        onClick={() => withQuestion(i, (x) => removeOption(x, k))}
                      >✕</button>
                    )}
                  </div>
                ))}
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] text-ink-faint">Tick the correct option.</span>
                  {!locked && canAddOption(q) && (
                    <button type="button" className="text-[12px] font-semibold text-forest" onClick={() => withQuestion(i, addOption)}>+ Add option</button>
                  )}
                </div>
              </div>
            ) : (
              <input
                aria-label={`Question ${i + 1} model answer`}
                className="mt-2 w-full rounded-md border border-[#D3DAD5] px-2.5 py-1.5 text-[12.5px]"
                placeholder="Model answer or marking points (optional, only staff see this)"
                value={q.modelAnswer}
                onChange={(e) => set(i, { modelAnswer: e.target.value })}
              />
            )}
          </div>
        ))}
      </fieldset>
      {!locked && (
        <div className="mt-3 flex flex-wrap gap-2">
          {allowedKinds.map((k) => (
            <Button key={k} onClick={() => onChange([...questions, blankQuestion(k)])}>+ {QUESTION_KIND_LABEL[k]}</Button>
          ))}
          {canAiDraft && aiStatus?.aiEnabled && (
            <>
              <Button disabled={!ai.subject || !ai.className} onClick={() => setDrafting(true)}
                title={!ai.subject ? "Pick the class and subject first." : undefined}>Draft questions with Bloom</Button>
              <Button disabled={!ai.subject || !ai.className} onClick={() => setImporting(true)}
                title={!ai.subject ? "Pick the class and subject first." : undefined}>Import a paper with Bloom</Button>
            </>
          )}
        </div>
      )}
      {drafting && (
        <AiQuestionsModal
          subject={ai.subject}
          className={ai.className}
          kind={ai.kind}
          onClose={() => setDrafting(false)}
          onAdd={(drafts) => { onChange([...questions, ...drafts]); setDrafting(false); }}
        />
      )}
      {importing && (
        <AiPaperImportModal
          subject={ai.subject}
          className={ai.className}
          kind={ai.kind}
          hasQuestions={questions.length > 0}
          onClose={() => setImporting(false)}
          onImported={(draft, replace) => { onImport(draft, replace); setImporting(false); }}
        />
      )}
    </div>
  );
}
