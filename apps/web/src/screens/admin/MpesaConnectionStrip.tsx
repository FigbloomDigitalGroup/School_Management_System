import { Link } from "react-router-dom";
import { apiGetMpesaConnection, connectionStatus, feesCapabilities } from "@figbloom/shared";
import type { MpesaConnection } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { mpesaConnectionKey } from "./MpesaConnection";

/** The strip's line, from the connection: what the badge says, and what the button offers. */
export function mpesaStripCopy(connection: MpesaConnection): { label: string; tone: "ok" | "warn" | "info" | "muted"; text: string; action: string } {
  const s = connectionStatus(connection);
  switch (s.stage) {
    case "unavailable":
      return { label: s.label, tone: s.tone, text: "Parents see how to pay by paybill. Connecting M-Pesa is not switched on for this system yet.", action: "Details" };
    case "not_connected":
      return { label: s.label, tone: s.tone, text: "Parents pay by paybill and send proof. Connect your own paybill to let them pay with a prompt on their phone.", action: "Connect M-Pesa" };
    case "needs_test":
      return { label: s.label, tone: s.tone, text: "Test the connection before parents can pay with M-Pesa.", action: "Test it" };
    case "refused":
      return { label: s.label, tone: s.tone, text: "Enter your consumer key and secret again to let parents pay with M-Pesa.", action: "Fix it" };
    case "ready":
      return { label: s.label, tone: s.tone, text: `Parents can pay with M-Pesa. The money goes to paybill ${connection.shortcode ?? ""}.`, action: "Manage" };
  }
}

/**
 * A line at the top of Fees (API build) saying whether the school's own M-Pesa is connected, with a way to the "Connect M-Pesa" screen. It is for the
 * school's finance administrator: anyone the API refuses sees nothing, and a failed read never breaks the Fees page.
 */
export function MpesaConnectionStrip() {
  const { tenant } = useTenantSession();
  const enabled = feesCapabilities().mpesaConnection;
  const q = useQuery(
    enabled ? mpesaConnectionKey(tenant.id) : null,
    () => apiGetMpesaConnection(tenant.id),
    { staleTime: 60_000 },
  );
  // no answer (still loading, refused, or failed) means no strip
  if (!enabled || !q.data) return null;
  const copy = mpesaStripCopy(q.data);
  const primary = q.data.available && !q.data.connected;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-white px-4 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <span className="text-[13px] font-semibold">M-Pesa</span>
        <Badge tone={copy.tone}>{copy.label}</Badge>
        <p className="min-w-0 text-[12.5px] leading-relaxed text-ink-muted">{copy.text}</p>
      </div>
      <Link
        to={`/s/${tenant.slug}/admin/mpesa`}
        className={`rounded-md border px-3.5 py-2 text-[12.5px] font-semibold transition ${
          primary ? "border-forest bg-forest text-white hover:bg-forest-deep" : "border-[#D3DAD5] bg-white text-ink hover:bg-page"
        }`}
      >
        {copy.action}
      </Link>
    </div>
  );
}
