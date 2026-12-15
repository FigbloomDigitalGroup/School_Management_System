import { useState } from "react";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TextField } from "../../components/ui/Field";
import { useToast } from "../../components/ui/Toast";
import { useTenantSession } from "../../lib/sessionContext";
import { apiDownloadInvoicePdf, apiSendInvoice, apiSendTermInvoices, userMessage, type DeliveryChannel } from "@figbloom/shared";

const ALL_CHANNELS: Array<{ id: DeliveryChannel; label: string }> = [
  { id: "email", label: "Email (with PDF invoice)" },
  { id: "sms", label: "SMS summary" },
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
 * to parents via Email (PDF), SMS, WhatsApp, Push, and In-app notifications.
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
  const [channels, setChannels] = useState<Set<DeliveryChannel>>(new Set(["email", "sms", "in_app", "push"]));
  const [customMessage, setCustomMessage] = useState("");
  const [busy, setBusy] = useState(false);

  function toggle(ch: DeliveryChannel) {
    setChannels((prev) => {
      const next = new Set(prev);
      if (next.has(ch)) next.delete(ch);
      else next.add(ch);
      return next;
    });
  }

  async function send() {
    if (channels.size === 0) {
      toast("Select at least one delivery channel.", "error");
      return;
    }
    if (!invoiceId && !termId) return;

    setBusy(true);
    try {
      const input = { channels: [...channels], customMessage };
      if (invoiceId) await apiSendInvoice(tenant.id, invoiceId, input);
      else if (termId) await apiSendTermInvoices(tenant.id, termId, input);
      toast(invoiceId ? "Invoice sent to parent(s)." : "Term invoices queued & dispatched to parents.");
      onClose();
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
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={busy} onClick={() => void send()}>
            {busy ? "Sending…" : "Send now"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <p className="mb-2 text-[12.5px] font-semibold text-ink">Delivery channels</p>
          <div className="space-y-1.5">
            {ALL_CHANNELS.map((ch) => (
              <label key={ch.id} className="flex items-center gap-2 text-[13px] text-ink">
                <input
                  type="checkbox"
                  checked={channels.has(ch.id)}
                  onChange={() => toggle(ch.id)}
                />
                <span>{ch.label}</span>
              </label>
            ))}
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
    </Modal>
  );
}
