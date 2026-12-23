import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TextField } from "../../components/ui/Field";
import { useToast } from "../../components/ui/Toast";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { TermSendConfirmation, sendNotConfirmed, termSendPlan } from "./SendInvoicesView";
import {
  apiDownloadInvoicePdf, apiSendInvoice, apiSendTermInvoices, apiSmsStatus, invoiceSendSummary, smsCapabilities, smsInvoiceOffer, userMessage,
  type DeliveryChannel, type InvoiceSendSummary,
} from "@figbloom/shared";

const ALL_CHANNELS: Array<{ id: DeliveryChannel; label: string }> = [
  { id: "email", label: "Email (with PDF invoice)" },
  { id: "sms", label: "Text message (SMS summary)" },
  { id: "whatsapp", label: "WhatsApp" },
  { id: "push", label: "Push notification" },
  { id: "in_app", label: "In-app notification" },
];

export async function downloadInvoicePdf(tenantId: string, invoiceId: string): Promise<void> {
  const blob = await apiDownloadInvoicePdf(tenantId, invoiceId);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `invoice-${invoiceId.slice(0, 8)}.pdf`;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Modal for sending either a single invoice (`invoiceId`) or all unpaid term invoices (`termId`)
 * to parents via Email (PDF), text message, WhatsApp, Push, and In-app notifications.
 *
 * The text box is offered only while texts are set up and the school has some left this month (`GET /sms`), and is never ticked for the person.
 * A whole term's send has a second step: the window says how many invoices go out, by which ways, and, with texts ticked, about how many texts that
 * is and how many the school has left this month, and sends only when the person confirms it (`termSendPlan`).
 * After sending, the window says what really happened on each channel, from the API's answer: it says "Sent" only for what was sent, and names
 * what was not sent and why (over this month's limit, a wrong number, not set up). When everything went it closes; otherwise it stays open to say so.
 */
export function SendInvoicesModal({
  open,
  onClose,
  invoiceId,
  termId,
  termName,
  invoiceCount,
}: {
  open: boolean;
  onClose: () => void;
  invoiceId?: string;
  termId?: string;
  /** For a term's send: the term's name and how many unpaid invoices it has, said in the confirmation (the API sends the unpaid ones only). */
  termName?: string;
  invoiceCount?: number;
}) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const [channels, setChannels] = useState<Set<DeliveryChannel>>(new Set(["email", "in_app", "push"]));
  const [customMessage, setCustomMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<InvoiceSendSummary | null>(null);
  const [step, setStep] = useState<"choose" | "confirm">("choose");
  const wholeTerm = !invoiceId && !!termId;
  // set at once, before the next render, so a second click on the same frame cannot send (and text) a second time
  const inFlight = useRef(false);
  const textsOn = smsCapabilities().invoiceTextOption;
  const statusQ = useQuery(open && textsOn ? `${tenant.id}:sms-status` : null, () => apiSmsStatus(tenant.id), { staleTime: 0 });
  const offer = textsOn ? smsInvoiceOffer(statusQ.data ?? null, !!statusQ.error && !statusQ.data) : { available: false, note: "" };

  // a text that cannot go is never left ticked
  useEffect(() => {
    if (!offer.available) setChannels((prev) => (prev.has("sms") ? new Set([...prev].filter((c) => c !== "sms")) : prev));
  }, [offer.available]);

  // a window opened again starts clean
  useEffect(() => {
    if (open) {
      setOutcome(null);
      setStep("choose");
    }
  }, [open]);

  // what a send would use: a text that cannot go is never counted
  const chosen = new Set(channels);
  if (!offer.available) chosen.delete("sms");
  const plan = wholeTerm ? termSendPlan({ invoices: invoiceCount ?? null, termName, channels: chosen, sms: statusQ.data ?? null, note: customMessage }) : null;

  function toggle(ch: DeliveryChannel) {
    setChannels((prev) => {
      const next = new Set(prev);
      if (next.has(ch)) next.delete(ch);
      else next.add(ch);
      return next;
    });
  }

  /** A term's send goes to its confirmation first; one invoice is sent at once. */
  function primary() {
    if (chosen.size === 0) {
      toast("Select at least one delivery channel.", "error");
      return;
    }
    if (wholeTerm && step === "choose") {
      setStep("confirm");
      return;
    }
    void send();
  }

  async function send() {
    if (chosen.size === 0) return;
    if (!invoiceId && !termId) return;
    if (plan && !plan.canSend) return;
    if (inFlight.current) return;
    inFlight.current = true;

    setBusy(true);
    try {
      const input = { channels: [...chosen], customMessage };
      const result = invoiceId ? await apiSendInvoice(tenant.id, invoiceId, input) : await apiSendTermInvoices(tenant.id, termId!, input);
      const summary = invoiceSendSummary(result, input.channels);
      if (summary.tone === "ok") {
        toast(summary.text);
        onClose();
      } else {
        // part or all of it did not go: say so here, where it can be read, and not in a toast that disappears
        setOutcome(summary);
      }
      // the texts left this month have changed
      statusQ.retry();
    } catch (err) {
      // no clear answer: part of it may have gone, and sending again could send it twice, so it is said here and not in a toast that disappears
      const unsure = sendNotConfirmed(err);
      if (unsure) setOutcome({ tone: "warn", text: unsure });
      else toast(userMessage(err), "error");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={invoiceId ? "Send invoice to parents" : "Send term invoices to parents"}
      actions={
        outcome ? (
          <Button variant="accent" onClick={onClose}>Close</Button>
        ) : wholeTerm && step === "confirm" ? (
          <>
            <Button disabled={busy} onClick={() => setStep("choose")}>Back</Button>
            <Button variant="accent" disabled={busy || !plan?.canSend} onClick={primary}>
              {busy ? "Sending…" : plan?.confirmLabel ?? "Send"}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="accent" disabled={busy} onClick={primary}>
              {wholeTerm ? "Continue" : busy ? "Sending…" : "Send now"}
            </Button>
          </>
        )
      }
    >
      {outcome ? (
        <p
          role="status"
          className={`rounded-lg border px-4 py-3 text-[13px] leading-relaxed ${outcome.tone === "error" ? "border-warn-ink text-warn-ink" : "border-line bg-sunken text-ink"}`}
        >
          {outcome.text}
        </p>
      ) : plan && step === "confirm" ? (
        <TermSendConfirmation plan={plan} />
      ) : (
      <div className="space-y-4">
        <div>
          <p className="mb-2 text-[12.5px] font-semibold text-ink">Delivery channels</p>
          <div className="space-y-1.5">
            {ALL_CHANNELS.map((ch) => {
              const isText = ch.id === "sms";
              const off = isText && !offer.available;
              return (
                <label key={ch.id} className={`flex items-center gap-2 text-[13px] ${off ? "text-ink-faint" : "text-ink"}`}>
                  <input
                    type="checkbox"
                    checked={channels.has(ch.id)}
                    disabled={off}
                    onChange={() => toggle(ch.id)}
                  />
                  <span>{ch.label}</span>
                  {isText && offer.note && <span className="text-[11.5px] text-ink-faint">· {offer.note}</span>}
                </label>
              );
            })}
          </div>
        </div>
        <TextField
          id="invoice-custom-note"
          label="Optional note to parents"
          placeholder="e.g. Please clear balances before mid-term break."
          value={customMessage}
          onChange={(e) => setCustomMessage(e.target.value)}
        />
      </div>
      )}
    </Modal>
  );
}
