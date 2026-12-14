import {
  MPESA_ENVIRONMENTS, MPESA_FIRST_PAYMENT_NOTE, connectionStatus, formatTestedAt,
  type MpesaConnection, type MpesaConnectionForm, type MpesaFormErrors,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { SelectField, TextField } from "../../components/ui/Field";

/** What the screen is doing right now: nothing, or one of its three calls. Everything is disabled while one is running. */
export type MpesaBusy = null | "save" | "test" | "disconnect";

export interface MpesaConnectionViewProps {
  connection: MpesaConnection;
  form: MpesaConnectionForm;
  errors: MpesaFormErrors;
  busy: MpesaBusy;
  /** What the last "Test connection" found, or null. */
  testResult: { tone: "ok" | "warn"; text: string } | null;
  onChange: (patch: Partial<MpesaConnectionForm>) => void;
  onSave: () => void;
  onTest: () => void;
  onDisconnect: () => void;
}

const STEPS: ReadonlyArray<string> = [
  "Sign in to Safaricom's Daraja portal (developer.safaricom.co.ke) with the account that owns your school's paybill.",
  "Open your app under My Apps. The consumer key and the consumer secret are shown there.",
  "The passkey is the Lipa na M-Pesa Online passkey Safaricom gave you for your paybill when your app went live.",
  "Copy each one exactly, with no spaces, and paste it below.",
];

/**
 * "Connect M-Pesa" (admin, API build): the school's finance administrator enters the school's OWN paybill and the secrets of its own Daraja app.
 * Parents' payments then go straight to that paybill; Figbloom never holds the money. The secrets are written once and never shown again, so the
 * form is always empty and replacing them means entering all three again. The parent does the loading, saving and testing; this only shows.
 */
export function MpesaConnectionView({ connection, form, errors, busy, testResult, onChange, onSave, onTest, onDisconnect }: MpesaConnectionViewProps) {
  const status = connectionStatus(connection);
  const working = busy !== null;
  const tested = formatTestedAt(connection.last_tested_at);

  return (
    <div className="grid max-w-[820px] gap-5 px-7 py-6">
      <section aria-label="Connection status" className="rounded-xl border border-line bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h2 className="text-[15px] font-semibold">M-Pesa payments</h2>
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
          {connection.connected && (
            <div className="flex gap-2">
              <Button onClick={onTest} disabled={working}>{busy === "test" ? "Testing…" : "Test connection"}</Button>
              <Button variant="danger" onClick={onDisconnect} disabled={working}>Disconnect</Button>
            </div>
          )}
        </div>
        <p className="mt-2.5 text-[13px] leading-relaxed text-ink-muted">{status.detail}</p>

        {connection.connected && (
          <dl className="mt-3.5 grid gap-x-6 gap-y-1.5 text-[12.5px]" style={{ gridTemplateColumns: "max-content 1fr" }}>
            <dt className="text-ink-faint">Paybill</dt>
            <dd className="font-mono">{connection.shortcode}</dd>
            <dt className="text-ink-faint">Environment</dt>
            <dd>{MPESA_ENVIRONMENTS.find((e) => e.value === connection.environment)?.label ?? connection.environment}</dd>
            <dt className="text-ink-faint">Last tested</dt>
            <dd>{tested ? `${tested}${connection.last_test_outcome === "unreachable" ? " (could not reach Safaricom)" : ""}` : "Not tested yet"}</dd>
          </dl>
        )}

        {testResult && (
          <p
            role="status"
            className={`mt-3.5 flex items-start gap-1.5 rounded-lg border px-3 py-2.5 text-[12.5px] leading-relaxed ${
              testResult.tone === "ok" ? "border-ok-ink/30 bg-ok-ink/5 text-ok-ink" : "border-warn-ink/30 bg-warn-ink/5 text-warn-ink"
            }`}
          >
            <span aria-hidden>{testResult.tone === "ok" ? "✓" : "✕"}</span>
            {testResult.text}
          </p>
        )}

        {status.stage === "ready" && <p className="mt-3 text-[12px] leading-relaxed text-ink-faint">{MPESA_FIRST_PAYMENT_NOTE}</p>}
      </section>

      {connection.available && (
        <section aria-label="Paybill and keys" className="rounded-xl border border-line bg-white p-5">
          <h2 className="text-[15px] font-semibold">{connection.connected ? "Replace your paybill and keys" : "Your paybill and Daraja keys"}</h2>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-muted">
            {connection.connected
              ? "Your saved keys are never shown again. To change anything, enter the paybill and all three keys again; the connection is then tested."
              : "Enter your school's own paybill and the keys from your Daraja app. They are saved encrypted and are never shown again."}
          </p>

          <form
            className="mt-4 grid gap-3.5"
            onSubmit={(e) => { e.preventDefault(); onSave(); }}
            autoComplete="off"
            noValidate
          >
            <div className="grid gap-3.5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
              <TextField
                id="mpesa-shortcode"
                label="Paybill number"
                mono
                inputMode="numeric"
                placeholder="e.g. 522533"
                value={form.shortcode}
                error={errors.shortcode}
                disabled={working}
                onChange={(e) => onChange({ shortcode: e.target.value })}
              />
              <SelectField
                id="mpesa-environment"
                label="Environment"
                hint={MPESA_ENVIRONMENTS.find((e) => e.value === form.environment)?.hint}
                value={form.environment}
                disabled={working}
                options={MPESA_ENVIRONMENTS.map((e) => ({ value: e.value, label: e.label }))}
                onChange={(e) => onChange({ environment: e.target.value as MpesaConnectionForm["environment"] })}
              />
            </div>
            <TextField
              id="mpesa-consumer-key"
              label="Consumer key"
              mono
              type="password"
              showToggle
              autoComplete="new-password"
              spellCheck={false}
              value={form.consumer_key}
              error={errors.consumer_key}
              disabled={working}
              onChange={(e) => onChange({ consumer_key: e.target.value })}
            />
            <TextField
              id="mpesa-consumer-secret"
              label="Consumer secret"
              mono
              type="password"
              showToggle
              autoComplete="new-password"
              spellCheck={false}
              value={form.consumer_secret}
              error={errors.consumer_secret}
              disabled={working}
              onChange={(e) => onChange({ consumer_secret: e.target.value })}
            />
            <TextField
              id="mpesa-passkey"
              label="Passkey"
              mono
              type="password"
              showToggle
              autoComplete="new-password"
              spellCheck={false}
              hint="The Lipa na M-Pesa Online passkey for this paybill."
              value={form.passkey}
              error={errors.passkey}
              disabled={working}
              onChange={(e) => onChange({ passkey: e.target.value })}
            />
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="max-w-[480px] text-[12px] leading-relaxed text-ink-faint">
                The money parents pay goes straight to this paybill. Figbloom never holds it. Saving asks you to confirm your password.
              </p>
              <Button type="submit" variant="primary" disabled={working}>
                {busy === "save" ? "Saving…" : connection.connected ? "Replace keys and test" : "Save and test"}
              </Button>
            </div>
          </form>
        </section>
      )}

      {connection.available && (
        <section aria-label="Where to find your keys" className="rounded-xl border border-line bg-sunken p-5">
          <h2 className="text-[14px] font-semibold">Where do I find these?</h2>
          <ol className="mt-2.5 grid list-decimal gap-1.5 pl-5 text-[12.5px] leading-relaxed text-ink-muted">
            {STEPS.map((s) => <li key={s}>{s}</li>)}
          </ol>
          <p className="mt-3 text-[12px] leading-relaxed text-ink-faint">
            Safaricom has to approve your app for your paybill (its Go Live step) before the live keys work. Until then you can try the Testing environment, which
            can still take real money from a real phone.
          </p>
        </section>
      )}
    </div>
  );
}
