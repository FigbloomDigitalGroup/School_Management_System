import {
  PAYMENT_RECEIPTS_SWITCH, SMS_LIMIT_NOTE, SMS_PURPOSE_FILTERS, formatSmsTime, smsErrorText, smsLeftLine, smsMessageAccountLabel, smsMessageStatus, smsOwnUsageLine, smsPurposeLabel,
  smsStatusCard, smsUsageLine,
  SMS_OWN_ACCOUNT_NOTE,
  type SmsMessage, type SmsPurpose, type SmsStatus,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { DataTable, type Column } from "../../components/ui/DataTable";
import { SelectField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";

export interface SmsMessagesViewProps {
  status: SmsStatus;
  messages: SmsMessage[];
  /** The purpose the log is filtered to; "" is every text. */
  filter: SmsPurpose | "";
  /** The first page of the log is being read. */
  logLoading: boolean;
  /** Why the log could not be read, or null. */
  logError: string | null;
  /** Another page is being read. */
  loadingMore: boolean;
  hasMore: boolean;
  onFilter: (value: SmsPurpose | "") => void;
  onLoadMore: () => void;
  onRetry: () => void;
  /**
   * The school's payment receipt switch (migration 207): on, being saved, and why the last change failed. Absent while it is read or
   * when it could not be read (the switch is then not shown).
   */
  receipts?: { on: boolean; saving: boolean; error: string | null } | null;
  onReceiptsChange?: (on: boolean) => void;
}

const COLUMNS: Column<SmsMessage>[] = [
  { key: "when", header: "When", width: "0.9fr", render: (m) => <span className="whitespace-nowrap text-[12.5px]">{formatSmsTime(m.created_at)}</span> },
  {
    key: "for",
    header: "What it was for",
    width: "1.2fr",
    render: (m) => {
      const account = smsMessageAccountLabel(m);
      return (
        <div className="min-w-0">
          <div>{smsPurposeLabel(m.purpose)}</div>
          {account && <div className="mt-0.5 text-[11.5px] text-ink-muted">{account}</div>}
        </div>
      );
    },
  },
  { key: "to", header: "To", width: "1fr", render: (m) => <span className="font-mono text-[12.5px]">{m.phone_masked}</span> },
  { key: "texts", header: "Texts", width: "0.5fr", align: "right", render: (m) => <span className="font-mono text-[12.5px]">{m.segments}</span> },
  {
    key: "status",
    header: "Status",
    width: "1.8fr",
    render: (m) => {
      const s = smsMessageStatus(m.status);
      const why = smsErrorText(m.status, m.error_code, m.account);
      return (
        <div className="min-w-0">
          <Badge tone={s.tone}>{s.label}</Badge>
          {why && <div className="mt-1 text-[11.5px] leading-snug text-ink-muted">{why}</div>}
        </div>
      );
    },
  },
];

/**
 * "Text messages" (admin/sms, school administrators): how many of the month's texts the school has used and has left, and the log of the texts
 * sent to parents. It shows counts, never prices. The parent loads and pages the log; this only shows.
 */
export function SmsMessagesView({
  status, messages, filter, logLoading, logError, loadingMore, hasMore, onFilter, onLoadMore, onRetry, receipts, onReceiptsChange,
}: SmsMessagesViewProps) {
  const card = smsStatusCard(status);
  const pct = status.monthly_limit > 0 ? Math.min(100, Math.round((status.used_this_month / status.monthly_limit) * 100)) : 0;
  // On the school's own SMS account there is no limit from Figbloom: no bar, no "texts left", and not a word about Figbloom's credit.
  const ownAccount = status.account === "school";
  // ...and while that account is not working, nothing at all is sent (Figbloom's account never stands in for it)
  const notSending = ownAccount && !status.configured;

  return (
    <div className="grid max-w-[1000px] gap-5 px-7 py-6">
      <section aria-label="Text messages this month" className="rounded-xl border border-line bg-white p-5">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[15px] font-semibold">This month</h2>
          <Badge tone={card.tone}>{card.label}</Badge>
        </div>
        {notSending ? (
          <p role="alert" data-testid="own-account-not-sending" className="mt-2.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2 text-[13px] font-medium leading-relaxed text-warn-ink">{card.detail}</p>
        ) : (
          <p className="mt-2.5 text-[13px] leading-relaxed text-ink-muted">{card.detail}</p>
        )}
        {ownAccount ? (
          <div className="mt-4">
            <p className="text-[18px] font-semibold tracking-tight">{smsOwnUsageLine(status)}</p>
          </div>
        ) : status.configured && (
          <div className="mt-4">
            <p className="text-[18px] font-semibold tracking-tight">{smsUsageLine(status)}</p>
            <div
              className="mt-2.5 h-2 max-w-[420px] overflow-hidden rounded-full bg-sunken"
              role="progressbar"
              aria-label="Texts used this month"
              aria-valuemin={0}
              aria-valuemax={status.monthly_limit}
              aria-valuenow={Math.min(status.used_this_month, status.monthly_limit)}
            >
              <div className="h-full rounded-full bg-forest" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-2 text-[13px] text-ink">{smsLeftLine(status)}</p>
          </div>
        )}
        <p className="mt-4 text-[12.5px] leading-relaxed text-ink-faint">{ownAccount ? SMS_OWN_ACCOUNT_NOTE : SMS_LIMIT_NOTE}</p>
      </section>

      {receipts && (
        <section aria-label={PAYMENT_RECEIPTS_SWITCH.title} className="rounded-xl border border-line bg-white p-5">
          <h2 className="text-[15px] font-semibold">{PAYMENT_RECEIPTS_SWITCH.title}</h2>
          <label className="mt-3 flex items-start gap-2.5">
            <input
              type="checkbox"
              className="mt-[3px]"
              checked={receipts.on}
              disabled={receipts.saving}
              onChange={(e) => onReceiptsChange?.(e.target.checked)}
              style={{ accentColor: "#17402A" }}
            />
            <span>
              <span className="text-[13.5px] font-medium text-ink">{PAYMENT_RECEIPTS_SWITCH.label}</span>
              <span className="mt-1 block text-[12.5px] leading-relaxed text-ink-muted">{PAYMENT_RECEIPTS_SWITCH.detail}</span>
            </span>
          </label>
          {receipts.error && <p role="alert" className="mt-2.5 text-[12.5px] text-warn-ink">{receipts.error}</p>}
        </section>
      )}

      <section aria-label="Texts sent" className="grid gap-3">
        {logError && messages.length === 0 ? (
          <SectionError what="load the texts" error={new Error(logError)} onRetry={onRetry} boxed />
        ) : (
          <DataTable
            title="Texts sent"
            rowsLabel="texts"
            columns={COLUMNS}
            rows={messages}
            rowKey={(m) => m.id}
            pageSize={0}
            minWidth="720px"
            filters={
              <div className="w-[200px]">
                <SelectField
                  id="sms-purpose"
                  label="Show"
                  value={filter}
                  onChange={(e) => onFilter(e.target.value as SmsPurpose | "")}
                  options={SMS_PURPOSE_FILTERS.map((f) => ({ value: f.value, label: f.label }))}
                />
              </div>
            }
            empty={logLoading
              ? { title: "Loading the texts…", body: "One moment." }
              : filter
                ? { title: "No texts of this kind", body: "Nothing of this kind has been texted yet. Choose All texts to see every text." }
                : { title: "No texts sent yet", body: "When the school texts parents (an announcement, a fee invoice, a sign-in invitation or a payment receipt), each text appears here with what happened to it." }}
          />
        )}
        {logError && messages.length > 0 && <SectionError what="load more texts" error={new Error(logError)} onRetry={onLoadMore} boxed />}
        {hasMore && !logError && (
          <div>
            <Button onClick={onLoadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</Button>
          </div>
        )}
      </section>
    </div>
  );
}
