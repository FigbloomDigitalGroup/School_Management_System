/**
 * Step-up prompts on an API build: the call the API refused with `reauth_required` ("confirm your password") or `mfa_required`
 * ("answer the two-step challenge"). The shared client calls a handler, waits for its promise, and retries the call once when it
 * resolves true (see `onReauthRequired` / `onMfaRequired` in api/client.ts). The handlers are not React, so this is the small
 * hand-over between them and `StepUpHost`, the component that draws the sheet:
 *
 *   handler -> requestStepUp("reauth") -> (the host shows the sheet) -> answerStepUp(true | false) -> the call is retried, or refused.
 *
 * There is only ever one prompt on screen: a second one asked for meanwhile waits its turn.
 *
 * A request is refused at once (false) when no host is mounted. The host is mounted while someone is signed in and the app is
 * unlocked; a call refused with "reauth_required" outside that (the sign-in screen has its own steps) must not wait for a sheet
 * that can never open. When the last host goes away, whatever is waiting is refused for the same reason.
 */

export type StepUpKind = "reauth" | "mfa";

interface Waiting {
  kind: StepUpKind;
  resolve: (confirmed: boolean) => void;
}

let hosts = 0;
const waiting: Waiting[] = [];
const listeners = new Set<() => void>();

function announce(): void {
  for (const listener of [...listeners]) listener();
}

/** The host calls this while it is on screen. Returns the way to say it is gone (safe to call more than once). */
export function registerStepUpHost(): () => void {
  hosts += 1;
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    hosts -= 1;
    if (hosts === 0) refuseAll();
  };
}

/** Refuses everything waiting. The calls that asked end with the API's own error, as they would with no handler. */
export function refuseAll(): void {
  const all = waiting.splice(0);
  for (const w of all) w.resolve(false);
  if (all.length > 0) announce();
}

/** Asks for a step-up. Resolves true once the person has confirmed it (so the call can go again), false if they cancelled or nothing could ask. */
export function requestStepUp(kind: StepUpKind): Promise<boolean> {
  if (hosts === 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    waiting.push({ kind, resolve });
    announce();
  });
}

/** The prompt that is on screen now, or null. */
export function currentStepUp(): StepUpKind | null {
  return waiting[0]?.kind ?? null;
}

/** The host's answer for the prompt on screen: true = confirmed, false = cancelled. The next waiting prompt, if any, comes up. */
export function answerStepUp(confirmed: boolean): void {
  const first = waiting.shift();
  if (!first) return;
  first.resolve(confirmed);
  announce();
}

export function subscribeStepUp(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
