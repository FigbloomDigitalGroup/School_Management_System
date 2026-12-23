import { useEffect, useState } from "react";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TextField } from "../../components/ui/Field";
import { useToast } from "../../components/ui/Toast";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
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
 * After sending, the window says what really happened on each channel, from the API's answer: it says "Sent" only for what was sent, and names
 * what was not sent and why (over this month's limit, a wrong number, not set up). When everything went it closes; otherwise it stays open to say so.
 */
export function SendInvoicesModal({
  open,
  onClose,
  invoiceId,
  termId,
}: {
  open: boolean;
  onClose: () => void;
  invoiceId?: string;
  termId?: string;
}) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const [channels, setChannels] = useState<Set<DeliveryChannel>>(new Set(["email", "in_app", "push"]));
  const [customMessage, setCustomMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<InvoiceSendSummary | null>(null);
  const textsOn = smsCapabilities().invoiceTextOption;
  const statusQ = useQuery(open && textsOn ? `${tenant.id}:sms-status` : null, () => apiSmsStatus(tenant.id), { staleTime: 0 });
  const offer = textsOn ? smsInvoiceOffer(statusQ.data ?? null, !!statusQ.error && !statusQ.data) : { available: false, note: "" };

  // a text that cannot go is never left ticked
  useEffect(() => {
    if (!offer.available) setChannels((prev) => (prev.has("sms") ? new Set([...prev].filter((c) => c !== "sms")) : prev));
  }, [offer.available]);

  // a window opened again starts clean
  useEffect(() => {
    if (open) setOutcome(null);
  }, [open]);

  function toggle(ch: DeliveryChannel) {
    setChannels((prev) => {
      const next = new Set(prev);
      if (next.has(ch)) next.delete(ch);
      else next.add(ch);
      return next;
    });
  }

  async function send() {
    const chosen = new Set(channels);
    if (!offer.available) chosen.delete("sms");
    if (chosen.size === 0) {
      toast("Select at least one delivery channel.", "error");
      return;
    }
    if (!invoiceId && !termId) return;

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
      toast(userMessage(err), "error");
    } finally {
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
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="accent" disabled={busy} onClick={() => void send()}>
              {busy ? "Sending…" : "Send now"}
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
