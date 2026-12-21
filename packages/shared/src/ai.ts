import { apiAskTutor, apiFetchAiStatus } from "./api/aiApi";
import { apiSaveAiSchoolSettings } from "./api/modulesApi";
import { NotOnApiError } from "./capabilities";
import type { QuestionDraft } from "./examPapers";
import type { ParentGuide } from "./homework";
import { type PaperImportDraft } from "./paperImport";
import type { ReportCardData } from "./reportCards";

/**
 * AI drafting for staff and the study helper for learners, through the
 * ai-assist edge function (supabase/functions/ai-assist). Every result here
 * is a draft: the screens put it in front of a person to edit, and nothing
 * is saved or sent until they do.
 */

/** A label for what AI drafting is, shown beside every AI button. */
export const AI_DRAFT_NOTE = "Bloom is an AI and can get things wrong. Read and edit before you save or send.";

// ------------------------------------------------------------------ report card comments

/** What the model is told about one learner: a first name and the results, nothing else. */
export interface AiLearner {
  ref: string;
  firstName: string;
  className: string;
  curriculum: "844" | "cbc";
  mean: number | null;
  grade: string | null;
  subjects: { name: string; average: number | null; grade: string | null }[];
  areas: { name: string; level: string | null; strands: { name: string; level: string }[] }[];
  competencies: { label: string; level: string }[];
  attendancePct: number | null;
  existing?: string;
}

/**
 * A stored report card cut down to what comment drafting needs. Deliberately
 * leaves out the surname, admission number, fees, position and anything about
 * other learners: none of it makes a better comment.
 */
export function learnerForAi(ref: string, d: ReportCardData, existing?: string | null): AiLearner {
  return {
    ref,
    firstName: d.learner.name.trim().split(/\s+/)[0] ?? "",
    className: d.learner.className,
    curriculum: d.scheme === "cbc" ? "cbc" : "844",
    mean: d.summary.mean,
    grade: d.summary.grade,
    subjects: d.subjects.map((s) => ({ name: s.name, average: s.average, grade: s.grade })),
    areas: d.cbe.map((a) => ({ name: a.area, level: a.level, strands: (a.strands ?? []).map((st) => ({ name: st.name, level: st.level })) })),
    competencies: (d.competencies ?? []).map((c) => ({ label: c.label, level: c.level })),
    attendancePct: d.attendance && d.attendance.days > 0 ? Math.round((d.attendance.present / d.attendance.days) * 100) : null,
    ...(existing?.trim() ? { existing: existing.trim() } : {}),
  };
}

export const AI_COMMENT_BATCH = 15;

/** Draft comments for up to AI_COMMENT_BATCH learners; split a class with chunk(). */
export async function draftReportComments(
  _who: "teacher" | "principal" | "both", _learners: AiLearner[],
): Promise<{ ref: string; teacher: string; principal: string }[]> {
  throw new NotOnApiError("AI report card comment drafting");
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ------------------------------------------------------------------ questions

export interface QuestionRequest {
  subject: string;
  topic: string;
  classLabel: string;
  curriculum: "844" | "cbc";
  kind: "exam" | "assessment";
  choice: number;
  short: number;
  long: number;
  difficulty: "easy" | "mixed" | "hard";
  notes?: string;
}

interface AiQuestion { kind: "choice" | "short" | "long"; prompt: string; options: string[]; correct_option: number; model_answer: string; points: number }

/** Turns the model's questions into the builder's drafts, dropping any that wouldn't be valid there. */
export function questionDraftsFromAi(questions: AiQuestion[]): QuestionDraft[] {
  return questions.flatMap((q): QuestionDraft[] => {
    const prompt = q.prompt?.trim();
    if (!prompt) return [];
    const points = Math.min(Math.max(Math.round(q.points || 1), 1), 100);
    if (q.kind === "choice") {
      const options = (q.options ?? []).map((o) => o.trim()).filter(Boolean).slice(0, 6);
      if (options.length < 2) return [];
      const correct = Number.isInteger(q.correct_option) && q.correct_option >= 0 && q.correct_option < options.length ? q.correct_option : null;
      return [{ kind: "choice", prompt, options, points, correctOption: correct, modelAnswer: q.model_answer?.trim() ?? "" }];
    }
    return [{ kind: q.kind === "long" ? "long" : "short", prompt, options: [], points, correctOption: null, modelAnswer: q.model_answer?.trim() ?? "" }];
  });
}

export async function draftQuestions(_req: QuestionRequest): Promise<QuestionDraft[]> {
  throw new NotOnApiError("AI question drafting");
}

// ------------------------------------------------------------------ importing a paper

export interface PaperImportRequest {
  /** Staged with paperImportPath(); the function deletes them once read. */
  paths: string[];
  subject: string;
  classLabel: string;
  curriculum: "844" | "cbc";
  kind: "exam" | "assessment";
  notes?: string;
}

/** Bloom reads an existing paper and returns it as builder drafts, flagged where the teacher should check. */
export async function importPaperWithAi(_req: PaperImportRequest): Promise<PaperImportDraft> {
  throw new NotOnApiError("AI paper import");
}

// ------------------------------------------------------------------ homework

export interface HomeworkDraftRequest {
  subject: string;
  topic: string;
  classLabel: string;
  curriculum: "844" | "cbc";
  youngLearner: boolean;
  notes?: string;
}

export async function draftHomework(_req: HomeworkDraftRequest): Promise<{ title: string; body: string; guide: ParentGuide }> {
  throw new NotOnApiError("AI homework drafting");
}

// ------------------------------------------------------------------ messages

export type MessageTone = "warm" | "formal" | "brief";
export type MessageLanguage = "en" | "sw" | "both";

export async function draftMessage(_input: {
  notes: string; audience: string; tone: MessageTone; language: MessageLanguage; schoolName?: string;
}): Promise<{ subject: string; body: string }> {
  throw new NotOnApiError("AI message drafting");
}

export async function translateMessage(_subject: string, _body: string, _to: "sw" | "en"): Promise<{ subject: string; body: string }> {
  throw new NotOnApiError("AI message translation");
}

// ------------------------------------------------------------------ study helper

export interface TutorTurn { role: "user" | "assistant"; content: string }

/** The helper's next reply. Throws an EdgeError with status 423 while an exam is open. */
export async function askTutor(messages: TutorTurn[]): Promise<string> {
  // The learner's study helper on the API: the public scope of /ai/query (api/aiApi.ts).
  return apiAskTutor(messages);
}

// ------------------------------------------------------------------ settings

/**
 * usedTokens counts each web search as a fixed number of tokens
 * (ai_tokens_per_search(), 20261029100000_bloom_web_search.sql); usedSearches
 * is how many of those there were.
 */
export interface AiStatus {
  aiEnabled: boolean; tutorEnabled: boolean; webSearchEnabled: boolean;
  monthlyTokens: number; usedTokens: number; usedSearches: number;
}

export async function fetchAiStatus(tenantId: string): Promise<AiStatus | null> {
  return apiFetchAiStatus(tenantId);
}

export async function saveAiSettings(tenantId: string, enabled: boolean, tutorEnabled: boolean, webSearchEnabled: boolean): Promise<void> {
  await apiSaveAiSchoolSettings(tenantId, enabled && tutorEnabled); return;
}
