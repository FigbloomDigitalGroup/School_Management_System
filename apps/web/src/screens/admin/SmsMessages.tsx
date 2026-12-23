import { useCallback, useEffect, useRef, useState } from "react";
import { apiSetSmsPreferences, apiSmsMessagesPage, apiSmsPreferences, apiSmsStatus, smsCapabilities, userMessage, type SmsMessage, type SmsPurpose } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { SmsMessagesView } from "./SmsMessagesView";

interface Log {
  messages: SmsMessage[];
  next: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

const FRESH: Log = { messages: [], next: null, loading: true, loadingMore: false, error: null };

/**
 * "Text messages" (admin/sms, API build, school administrators): the school's texts used and left this month, and the log of every text sent to
 * parents, newest first, filtered by what it was for and paged with "Load more". Phone numbers come masked from the API.
 */
export function SmsMessages() {
  const { tenant } = useTenantSession();
  const on = smsCapabilities().textMessagesPage;
  const statusQ = useQuery(on ? `${tenant.id}:sms-status` : null, () => apiSmsStatus(tenant.id), { staleTime: 0 });
  // The school's payment receipt switch (migration 207). While it is read, or if it cannot be, the switch is not shown.
  const prefsQ = useQuery(on ? `${tenant.id}:sms-preferences` : null, () => apiSmsPreferences(tenant.id), { staleTime: 0 });
  const [receiptsOn, setReceiptsOn] = useState<boolean | null>(null);
  const [receiptsSaving, setReceiptsSaving] = useState(false);
  const [receiptsError, setReceiptsError] = useState<string | null>(null);
  const receiptsShown = receiptsOn ?? prefsQ.data?.payment_receipts ?? null;
  const [filter, setFilter] = useState<SmsPurpose | "">("");
  const [log, setLog] = useState<Log>(FRESH);
  const [reload, setReload] = useState(0);
  // A reply that comes back after the filter changed (or the page was left) is not put on screen.
  const generation = useRef(0);

  useEffect(() => {
    if (!on) return;
    const mine = ++generation.current;
    setLog(FRESH);
    apiSmsMessagesPage(tenant.id, { purpose: filter || undefined })
      .then((page) => {
        if (generation.current === mine) setLog({ messages: page.messages, next: page.nextCursor, loading: false, loadingMore: false, error: null });
      })
      .catch((err: unknown) => {
        if (generation.current === mine) setLog({ ...FRESH, loading: false, error: userMessage(err) });
      });
    return () => { generation.current += 1; };
  }, [on, tenant.id, filter, reload]);

  const loadMore = useCallback(() => {
    if (!log.next) {
      // the retry after a failed first page
      setReload((n) => n + 1);
      return;
    }
    const mine = generation.current;
    setLog((l) => ({ ...l, loadingMore: true, error: null }));
    apiSmsMessagesPage(tenant.id, { purpose: filter || undefined, cursor: log.next })
      .then((page) => {
        if (generation.current === mine) setLog((l) => ({ ...l, messages: [...l.messages, ...page.messages], next: page.nextCursor, loadingMore: false }));
      })
      .catch((err: unknown) => {
        if (generation.current === mine) setLog((l) => ({ ...l, loadingMore: false, error: userMessage(err) }));
      });
  }, [tenant.id, filter, log.next]);

  const changeReceipts = useCallback((next: boolean) => {
    setReceiptsSaving(true);
    setReceiptsError(null);
    apiSetSmsPreferences(tenant.id, { paymentReceipts: next })
      .then((r) => setReceiptsOn(r.paymentReceipts))
      .catch((err: unknown) => setReceiptsError(`Could not change it: ${userMessage(err)}`))
      .finally(() => setReceiptsSaving(false));
  }, [tenant.id]);

  return (
    <>
      <PageHead
        eyebrow="Communication · Text messages"
        title="Text messages"
        blurb="The texts your school has sent to parents: how many it has used this month, how many are left, and what happened to each one."
      />
      {statusQ.loading ? (
        <div className="grid max-w-[1000px] gap-5 px-7 py-6">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : statusQ.error || !statusQ.data ? (
        <div className="max-w-[1000px] px-7 py-6">
          <SectionError what="load the text messages" error={new Error(userMessage(statusQ.error))} onRetry={statusQ.retry} boxed />
        </div>
      ) : (
        <SmsMessagesView
          status={statusQ.data}
          messages={log.messages}
          filter={filter}
          logLoading={log.loading}
          logError={log.error}
          loadingMore={log.loadingMore}
          hasMore={log.next !== null}
          onFilter={setFilter}
          onLoadMore={loadMore}
          onRetry={() => setReload((n) => n + 1)}
          receipts={receiptsShown === null ? null : { on: receiptsShown, saving: receiptsSaving, error: receiptsError }}
          onReceiptsChange={changeReceipts}
        />
      )}
    </>
  );
}
