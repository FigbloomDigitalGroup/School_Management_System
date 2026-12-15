/** Pure step arithmetic for Wizard, kept free of React Native imports so it can be unit-tested on its own. */

export interface WizardPosition {
  /** Zero-based, and always a real step (or 0 when there are none). */
  index: number;
  total: number;
  first: boolean;
  last: boolean;
  /** "Step 2 of 4", for the eye and for a screen reader. */
  label: string;
}

/** Keeps a step number on a real step: a parent may hand over fewer steps than before while the wizard is on a later one. */
export function clampStep(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(Math.max(Math.trunc(index) || 0, 0), total - 1);
}

export function wizardPosition(index: number, total: number): WizardPosition {
  const at = clampStep(index, total);
  return { index: at, total, first: at === 0, last: at >= total - 1, label: `Step ${at + 1} of ${Math.max(total, 1)}` };
}

/** The step a "Next" goes to: one on, and no further than the last. */
export function stepAfter(index: number, total: number): number {
  return clampStep(index + 1, total);
}

/** The step a "Back" goes to: one back, and no further than the first. */
export function stepBefore(index: number, total: number): number {
  return clampStep(index - 1, total);
}

/** What the primary button does on this step: move on, finish, or (a step that is not ready) neither. */
export function primaryAction(position: WizardPosition, canContinue: boolean): "next" | "finish" | "blocked" {
  if (!canContinue) return "blocked";
  return position.last ? "finish" : "next";
}
