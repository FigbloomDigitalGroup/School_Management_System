import { useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  EMPTY_MPESA_FORM, apiDisconnectMpesaConnection, apiGetMpesaConnection, apiSaveMpesaConnection, apiTestMpesaConnection, connectionErrorMessage,
  isConnectionForbidden, testOutcomeMessage, userMessage, validateMpesaForm,
} from "@figbloom/shared";
import type { MpesaConnectionForm, MpesaFormErrors } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { MpesaConnectionView, type MpesaBusy } from "./MpesaConnectionView";

/** The key the connection (and the strip on Fees) read through; a change here refetches both. */
export const mpesaConnectionKey = (tenantId: string) => `${tenantId}:mpesa-connection`;

/**
 * "Connect M-Pesa" (admin/mpesa, API build; opened from Fees). Loads the school's connection, saves it, tests it and disconnects it. The secrets
 * live only in this form's state: they are cleared the moment a save is accepted and are never put in the query cache, a toast or a message.
 * Saving and disconnecting ask for the password again through the session guard's reauth dialog, and the call is retried once it is confirmed.
 */
export function MpesaConnection() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const key = mpesaConnectionKey(tenant.id);
  const connectionQ = useQuery(key, () => apiGetMpesaConnection(tenant.id), { staleTime: 0 });

  const [form, setForm] = useState<MpesaConnectionForm>(EMPTY_MPESA_FORM);
  // The paybill and the environment are not secret, so a connected school sees its own filled in (to replace only the keys); typing in either wins.
  const [touched, setTouched] = useState<{ shortcode: boolean; environment: boolean }>({ shortcode: false, environment: false });
  const [errors, setErrors] = useState<MpesaFormErrors>({});
  const [busy, setBusy] = useState<MpesaBusy>(null);
  const [testResult, setTestResult] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const connection = connectionQ.data;
  const shown: MpesaConnectionForm = {
    ...form,
    shortcode: touched.shortcode || !connection?.connected ? form.shortcode : (connection.shortcode ?? form.shortcode),
    environment: touched.environment || !connection?.connected || !connection.environment ? form.environment : connection.environment,
  };

  function change(patch: Partial<MpesaConnectionForm>) {
    setForm((f) => ({ ...f, ...patch }));
    setTouched((t) => ({ shortcode: t.shortcode || "shortcode" in patch, environment: t.environment || "environment" in patch }));
    // a field that is being corrected stops showing its old complaint
    setErrors((e) => {
      const next = { ...e };
      for (const k of Object.keys(patch) as Array<keyof MpesaConnectionForm>) delete next[k];
      return next;
    });
  }

  function refresh() {
    invalidate(key);
  }

  async function runTest(): Promise<void> {
    setBusy("test");
    try {
      const r = await apiTestMpesaConnection(tenant.id);
      setTestResult(testOutcomeMessage(r.outcome));
    } catch (err) {
      setTestResult({ tone: "warn", text: connectionErrorMessage(err, "test") });
    } finally {
      setBusy(null);
      refresh();
    }
  }

  async function save(): Promise<void> {
    const checked = validateMpesaForm(shown);
    setErrors(checked.errors);
    if (!checked.input) return;
    setBusy("save");
    setTestResult(null);
    try {
      await apiSaveMpesaConnection(tenant.id, checked.input);
    } catch (err) {
      toast(connectionErrorMessage(err, "save"), "error");
      setBusy(null);
      return;
    }
    // saved: the secrets are no longer needed here, so they are not kept
    setForm({ ...EMPTY_MPESA_FORM, shortcode: checked.input.shortcode, environment: checked.input.environment });
    setTouched({ shortcode: true, environment: true });
    refresh();
    toast("Saved.");
    await runTest();
  }

  async function disconnect(): Promise<void> {
    setBusy("disconnect");
    try {
      await apiDisconnectMpesaConnection(tenant.id);
      setConfirmOff(false);
      setTestResult(null);
      toast("M-Pesa disconnected. Parents will see how to pay by paybill.");
    } catch (err) {
      toast(connectionErrorMessage(err, "disconnect"), "error");
      setConfirmOff(false);
    } finally {
      setBusy(null);
      refresh();
    }
  }

  return (
    <>
      <PageHead
        eyebrow="Fees · Online payments"
        title="Connect M-Pesa"
        blurb="Let parents pay fees with a prompt on their phone. The money goes straight to your school's own paybill; Figbloom never holds it."
        actions={<Button onClick={() => navigate(`/s/${tenant.slug}/admin/fees`)}>← Back to fees</Button>}
      />

      {connectionQ.loading ? (
        <div className="grid max-w-[820px] gap-5 px-7 py-6">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-72 w-full" />
        </div>
      ) : connectionQ.error && isConnectionForbidden(connectionQ.error) ? (
        <div className="max-w-[820px] px-7 py-6">
          <p className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            Only the school's finance administrator can connect M-Pesa. Ask them, or ask a school administrator to give you the Fees area with full access.
          </p>
        </div>
      ) : connectionQ.error || !connection ? (
        <div className="max-w-[820px] px-7 py-6">
          <SectionError what="load the M-Pesa connection" error={new Error(userMessage(connectionQ.error))} onRetry={connectionQ.retry} boxed />
        </div>
      ) : (
        <MpesaConnectionView
          connection={connection}
          form={shown}
          errors={errors}
          busy={busy}
          testResult={testResult}
          onChange={change}
          onSave={() => void save()}
          onTest={() => void runTest()}
          onDisconnect={() => setConfirmOff(true)}
        />
      )}

      <Modal
        open={confirmOff}
        onClose={() => { if (busy !== "disconnect") setConfirmOff(false); }}
        eyebrow="M-PESA"
        title="Disconnect M-Pesa?"
        blurb="Parents will see how to pay by paybill instead of a prompt on their phone. Your saved keys are deleted from Figbloom, so you would enter them again to reconnect."
        width={460}
        actions={
          <>
            <Button onClick={() => setConfirmOff(false)} disabled={busy === "disconnect"}>Keep it connected</Button>
            <Button variant="danger" onClick={() => void disconnect()} disabled={busy === "disconnect"}>
              {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-relaxed text-ink-muted">
          A payment prompt that is still waiting on someone's phone stops you disconnecting for a few minutes. Money already paid is not affected.
        </p>
      </Modal>
    </>
  );
}
