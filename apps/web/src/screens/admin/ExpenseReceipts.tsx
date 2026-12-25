import { useEffect, useRef, useState } from "react";
import { EXPENSE_RECEIPTS_MAX, apiExpenseReceiptFile, formatFileSize, userMessage, type ApiExpenseReceipt } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Skeleton } from "../../components/ui/Skeleton";
import { RECEIPT_TYPES, addReceipts, receiptLine } from "./ExpenseReceiptsView";

/**
 * The receipts in the window of an expense: the ones kept with it, to look at and to remove, and the files chosen now. A chosen file waits with the
 * rest of the form and goes up when the expense is saved; a window closed without saving sends nothing. Without `onWaiting` the receipts are only
 * shown (a cancelled expense), and nothing is when there are none.
 */
export function ExpenseReceipts({ kept, onRemove, waiting = [], onWaiting, sending = null, onStop, disabled = false, tenantId, timeZone }: {
  kept: readonly ApiExpenseReceipt[];
  /** Absent: they cannot be removed. */
  onRemove?: (receipt: ApiExpenseReceipt) => void;
  waiting?: readonly File[];
  onWaiting?: (files: File[]) => void;
  /** While they go up: which one, of how many. */
  sending?: { nth: number; of: number } | null;
  onStop?: () => void;
  disabled?: boolean;
  tenantId: string;
  timeZone?: string;
}) {
  const chooser = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [shownId, setShownId] = useState<string | null>(null);
  if (!onWaiting && kept.length === 0) return null;

  function choose(files: readonly File[]) {
    const next = addReceipts(waiting, files, kept.length);
    setProblem(next.problem);
    onWaiting!(next.waiting);
  }

  return (
    <section aria-label="Receipts" className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <div>
        <h3 className="text-small font-semibold">Receipts</h3>
        {onWaiting && <p className="mt-0.5 text-[11.5px] leading-snug text-ink-faint">Optional: a photo or a PDF of the receipt, up to 10 MB each and at most {EXPENSE_RECEIPTS_MAX}.</p>}
      </div>

      {(kept.length > 0 || waiting.length > 0) && (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {kept.map((r) => (
            <li key={r.id} className="rounded-md border border-line-soft bg-white px-2.5 py-1.5">
              <div className="flex items-center gap-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-semibold">{r.file_name}</span>
                  <span className="block text-[11px] leading-snug text-ink-faint">{receiptLine(r, timeZone)}</span>
                </span>
                <Button type="button" aria-expanded={shownId === r.id} aria-label={`${shownId === r.id ? "Hide" : "Show"} ${r.file_name}`} onClick={() => setShownId((id) => (id === r.id ? null : r.id))}>
                  {shownId === r.id ? "Hide" : "Show"}
                </Button>
                {onRemove && <Button type="button" disabled={disabled} aria-label={`Remove ${r.file_name}`} onClick={() => onRemove(r)}>Remove</Button>}
              </div>
              {shownId === r.id && <ReceiptFile receipt={r} tenantId={tenantId} />}
            </li>
          ))}
          {waiting.map((f) => (
            <li key={`${f.name} ${f.size} ${f.lastModified}`} className="flex items-center gap-2.5 rounded-md border border-dashed border-[#D3DAD5] bg-white px-2.5 py-1.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-semibold">{f.name}</span>
                <span className="block text-[11px] leading-snug text-ink-faint">{formatFileSize(f.size)} · added when you save</span>
              </span>
              <Button type="button" disabled={disabled} aria-label={`Remove ${f.name}, not added yet`} onClick={() => { setProblem(null); onWaiting!(waiting.filter((x) => x !== f)); }}>Remove</Button>
            </li>
          ))}
        </ul>
      )}

      {sending ? (
        <p role="status" className="flex flex-wrap items-center gap-3 text-[12.5px] text-ink-muted">
          {sending.of === 1 ? "Sending the receipt…" : `Sending receipt ${sending.nth} of ${sending.of}…`}
          {onStop && <Button type="button" onClick={onStop}>Stop sending</Button>}
        </p>
      ) : (
        onWaiting && kept.length + waiting.length < EXPENSE_RECEIPTS_MAX && (
          <div>
            <input
              ref={chooser}
              type="file"
              multiple
              accept={RECEIPT_TYPES}
              className="hidden"
              aria-label="Photo or PDF of the receipt"
              onChange={(e) => { choose(Array.from(e.target.files ?? [])); e.target.value = ""; }}
            />
            <Button type="button" disabled={disabled} onClick={() => chooser.current?.click()}>Add a photo or PDF</Button>
          </div>
        )
      )}
      {problem && <p role="alert" className="text-[12px] leading-snug text-warn-ink">{problem}</p>}
    </section>
  );
}

/** The file itself, read when it is asked for: the photo or the PDF in the window, and a way to save it. */
function ReceiptFile({ receipt, tenantId }: { receipt: ApiExpenseReceipt; tenantId: string }) {
  const [file, setFile] = useState<{ url: string } | { failure: string } | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let closed = false;
    let url: string | null = null;
    setFile(null);
    apiExpenseReceiptFile(receipt, tenantId).then(
      (blob) => {
        if (closed) return;
        url = URL.createObjectURL(blob);
        setFile({ url });
      },
      (err: unknown) => { if (!closed) setFile({ failure: userMessage(err) }); },
    );
    return () => {
      closed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [receipt, tenantId, tries]);

  if (file === null) return <div className="mt-2" role="status" aria-label="Opening the receipt"><Skeleton className="h-40 w-full rounded-lg" /></div>;
  if ("failure" in file) {
    return (
      <p role="alert" className="mt-2 flex flex-wrap items-center gap-3 text-[12.5px] text-warn-ink">
        {file.failure}
        <Button type="button" onClick={() => setTries((n) => n + 1)}>Try again</Button>
      </p>
    );
  }
  return (
    <div className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-2">
      {receipt.content_type === "application/pdf" ? (
        <>
          {/* a phone's browser shows a PDF badly inside a page, or not at all: there it is saved and opened */}
          <iframe src={file.url} title={receipt.file_name} className="hidden h-[60vh] w-full rounded-lg border border-line-soft sm:block" />
          <p className="text-[12.5px] text-ink-muted sm:hidden">Download the PDF to read it.</p>
        </>
      ) : (
        <img src={file.url} alt={receipt.file_name} className="max-h-[60vh] w-full rounded-lg border border-line-soft object-contain" />
      )}
      <a href={file.url} download={receipt.file_name} className="justify-self-start text-[12.5px] font-semibold text-forest underline">Download</a>
    </div>
  );
}
