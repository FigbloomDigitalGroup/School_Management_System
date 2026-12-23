import {
  SMS_ACCOUNT_CHOICES, SMS_KEYS_AGAIN_NOTE, SMS_SAVED_NOT_TESTED, SMS_SENDER_NAME_MAX, smsAccountBadge, smsAccountIdLabel, smsAccountLabel, smsCount, smsProviderLabel,
  type PlatformSmsOwnAccountSummary, type SmsAccountChoice, type SmsConnectionProblems,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TextField } from "../../components/ui/Field";

/** What is happening in the dialog: nothing, or the one call it is waiting for. */
export type SmsAccountBusy = null | "saving" | "testing" | "disconnecting";

/**
 * The "SMS account" dialog of one school (platform console). The keys live only in this state: the parent clears `apiKey` and `accountId` the
 * moment they are saved, and drops the whole state on cancel or close. Nothing here is ever filled in from the server, because the API does
 * not give a saved key back.
 */
export interface SmsAccountDialogState {
  schoolId: string;
  schoolName: string;
  /** The school's monthly limit on Figbloom's account, for the sentence that confirms going back to it. */
  monthlyLimit: number;
  /** The school's own account now; null when it sends through Figbloom's. */
  current: PlatformSmsOwnAccountSummary | null;
  /** Can this server keep schools' SMS keys? null while that is being read. */
  available: boolean | null;
  choice: SmsAccountChoice;
  senderId: string;
  apiKey: string;
  accountId: string;
  /** What is wrong with each field, from the last Save. */
  problems: SmsConnectionProblems;
  /** Why the last save, test or disconnect failed. */
  error: string | null;
  /** "form": choosing and typing. "saved": the keys were saved. */
  step: "form" | "saved";
  /** Asking "go back to Figbloom's account?" before the disconnect. */
  confirmDisconnect: boolean;
  busy: SmsAccountBusy;
  /** What the last test said. */
  test: { tone: "ok" | "warn"; text: string } | null;
}

export interface SmsAccountDialogViewProps {
  state: SmsAccountDialogState;
  onChoice: (choice: SmsAccountChoice) => void;
  onField: (field: "senderId" | "apiKey" | "accountId", value: string) => void;
  onSave: () => void;
  onTest: () => void;
  /** "Use Figbloom's account" was pressed: ask first. */
  onAskDisconnect: () => void;
  onCancelDisconnect: () => void;
  onDisconnect: () => void;
  onClose: () => void;
}

/** What the school's account is called in the dialog's heading line. */
function CurrentLine({ current }: { current: PlatformSmsOwnAccountSummary | null }) {
  if (!current) {
    return <p className="text-[13px] text-ink-muted">Now: <span className="font-medium text-ink">{smsAccountLabel(null)}</span></p>;
  }
  const badge = smsAccountBadge(current);
  return (
    <p className="flex flex-wrap items-center gap-2 text-[13px] text-ink-muted">
      <span>Now: <span className="font-medium text-ink">{smsAccountLabel(current)}</span></span>
      <Badge tone={badge.tone}>{badge.label}</Badge>
    </p>
  );
}

function TestResult({ test }: { test: NonNullable<SmsAccountDialogState["test"]> }) {
  return (
    <p
      role={test.tone === "ok" ? "status" : "alert"}
      data-testid="sms-test-result"
      className={test.tone === "ok"
        ? "rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] leading-relaxed text-ink"
        : "rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2 text-[12.5px] leading-relaxed text-warn-ink"}
    >
      {test.text}
    </p>
  );
}

export function SmsAccountDialogView({ state, onChoice, onField, onSave, onTest, onAskDisconnect, onCancelDisconnect, onDisconnect, onClose }: SmsAccountDialogViewProps) {
  const { current, choice, busy } = state;
  const working = busy !== null;
  const own = choice !== "figbloom";
  const cannotKeep = state.available === false;
  const close = () => { if (!working) onClose(); };
  const title = `SMS account · ${state.schoolName}`;

  // ---- after the keys were saved
  if (state.step === "saved") {
    return (
      <Modal
        open
        onClose={close}
        eyebrow="PLATFORM · SMS"
        title={title}
        actions={
          <>
            <Button onClick={close} disabled={working}>Close</Button>
            {current && <Button variant="primary" onClick={onTest} disabled={working}>{busy === "testing" ? "Testing…" : state.test ? "Test again" : "Test connection"}</Button>}
          </>
        }
      >
        <div className="grid gap-3.5">
          <CurrentLine current={current} />
          {state.test ? (
            <TestResult test={state.test} />
          ) : (
            <p role="alert" data-testid="sms-saved-note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2 text-[12.5px] leading-relaxed text-warn-ink">{SMS_SAVED_NOT_TESTED}</p>
          )}
          {state.error && <p role="alert" className="text-[12.5px] text-warn-ink">{state.error}</p>}
        </div>
      </Modal>
    );
  }

  // ---- asking before going back to Figbloom's account
  if (state.confirmDisconnect) {
    return (
      <Modal
        open
        onClose={close}
        eyebrow="PLATFORM · SMS"
        title={title}
        actions={
          <>
            <Button onClick={onCancelDisconnect} disabled={working}>Go back</Button>
            <Button variant="primary" onClick={onDisconnect} disabled={working}>{busy === "disconnecting" ? "Changing…" : "Use Figbloom's account"}</Button>
          </>
        }
      >
        <div className="grid gap-3.5">
          <CurrentLine current={current} />
          <p data-testid="sms-disconnect-confirm" className="text-[13.5px] leading-relaxed text-ink">
            The school&apos;s texts will go through Figbloom&apos;s account again, under its monthly limit of {smsCount(state.monthlyLimit)}.
          </p>
          <p className="text-[12.5px] leading-relaxed text-ink-muted">The school&apos;s own keys are erased. To use its own account again, enter the keys again.</p>
          {state.error && <p role="alert" className="text-[12.5px] text-warn-ink">{state.error}</p>}
        </div>
      </Modal>
    );
  }

  // ---- choosing and typing
  const idLabel = own ? smsAccountIdLabel(choice) : "";
  const provider = own ? smsProviderLabel(choice) : "";
  const goingBack = !own && current !== null;

  return (
    <Modal
      open
      onClose={close}
      eyebrow="PLATFORM · SMS"
      title={title}
      blurb="Which SMS account this school's texts are sent through. The texts still start with the school's name."
      actions={
        <>
          <Button onClick={close} disabled={working}>Cancel</Button>
          {current && own && <Button onClick={onTest} disabled={working}>{busy === "testing" ? "Testing…" : "Test saved keys"}</Button>}
          {goingBack ? (
            <Button variant="primary" onClick={onAskDisconnect} disabled={working}>Use Figbloom&apos;s account</Button>
          ) : (
            <Button type="submit" form="sms-account-form" variant="primary" disabled={working || !own || cannotKeep}>{busy === "saving" ? "Saving…" : "Save"}</Button>
          )}
        </>
      }
    >
      <form
        id="sms-account-form"
        className="grid gap-3.5"
        autoComplete="off"
        onSubmit={(e) => { e.preventDefault(); if (!working && own && !cannotKeep) onSave(); }}
      >
        <CurrentLine current={current} />

        <fieldset className="grid gap-1.5" disabled={working}>
          <legend className="mb-1.5 text-small font-semibold">Send this school&apos;s texts through</legend>
          {SMS_ACCOUNT_CHOICES.map((c) => (
            <label key={c.value} className="flex items-center gap-2.5 text-[13.5px]">
              <input
                type="radio"
                name="sms-account-choice"
                value={c.value}
                checked={choice === c.value}
                onChange={() => onChoice(c.value)}
                style={{ accentColor: "#17402A" }}
              />
              <span>{c.label}</span>
            </label>
          ))}
        </fieldset>

        {!own && !current && <p className="text-[12.5px] leading-relaxed text-ink-muted">This school already sends through Figbloom&apos;s account, under its monthly limit of {smsCount(state.monthlyLimit)}. Choose an own account above to connect one.</p>}

        {own && cannotKeep && (
          <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2 text-[12.5px] leading-relaxed text-warn-ink">
            This server can&apos;t keep schools&apos; SMS keys yet, so a school&apos;s own account can&apos;t be connected here. Ask the developers to set it up.
          </p>
        )}

        {own && (
          <div className="grid gap-3">
            <p className="text-[12.5px] leading-relaxed text-ink-muted">
              The school pays {provider} directly; Figbloom does not bill these texts and its monthly limit does not apply.
              {current ? ` ${SMS_KEYS_AGAIN_NOTE}` : ""} Until a test passes, none of the school&apos;s texts are sent.
            </p>
            <TextField
              id="sms-account-sender"
              label="Sender name"
              hint={`Up to ${SMS_SENDER_NAME_MAX} characters: letters, digits, space . _ -`}
              autoComplete="off"
              maxLength={SMS_SENDER_NAME_MAX}
              value={state.senderId}
              disabled={working}
              error={state.problems.senderId}
              onChange={(e) => onField("senderId", e.target.value)}
            />
            <TextField
              id="sms-account-key"
              label="API key"
              hint="Kept encrypted. It is never shown again."
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={state.apiKey}
              disabled={working}
              error={state.problems.apiKey}
              onChange={(e) => onField("apiKey", e.target.value)}
            />
            <TextField
              id="sms-account-id"
              label={idLabel}
              autoComplete="off"
              spellCheck={false}
              value={state.accountId}
              disabled={working}
              error={state.problems.accountId}
              onChange={(e) => onField("accountId", e.target.value)}
            />
          </div>
        )}

        {state.test && <TestResult test={state.test} />}
        {state.error && <p role="alert" className="text-[12.5px] leading-relaxed text-warn-ink">{state.error}</p>}
      </form>
    </Modal>
  );
}
