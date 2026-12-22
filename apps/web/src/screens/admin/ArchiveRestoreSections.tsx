import { useState, type ReactNode } from "react";
import { archiveTerm, fetchArchivedClasses, fetchArchivedSubjects, fetchCurrentYearTerms, restoreClass, setupCapabilities, type ClassGroup, type Term } from "@figbloom/shared";
import { confirmDialog } from "../../components/ui/Confirm";
import { useToast } from "../../components/ui/Toast";
import { useTenantSession } from "../../lib/sessionContext";
import { useAsync } from "../../lib/useAsync";
import {
  ArchivedClassesView, ArchivedSubjectsView, RESTORED_CLASS_NOTE, TermsOfYearView, archivedClassesLabel, archivedSubjectsLabel, archiveTermConfirm, restoreClassConfirm,
} from "./ArchiveRestoreView";

const reasonOf = (err: unknown): string => (err as { message?: string } | null)?.message ?? "Please try again.";

/** A disclosure that reads its list only when it is opened, so the page's own list does not wait for it. */
function Disclosure({ label, children, onToggle, open }: { label: string; children: ReactNode; open: boolean; onToggle: () => void }) {
  return (
    <section className="mt-5">
      <button type="button" onClick={onToggle} aria-expanded={open} className="text-[12.5px] font-semibold text-leaf hover:underline">
        {open ? "−" : "+"} {label}
      </button>
      {open && <div className="mt-2.5">{children}</div>}
    </section>
  );
}

/**
 * The current year's archived classes under the Classes list, with Restore on each. `listKey` changes when the page's own list is reloaded (a class
 * was archived there), `onRestored` reloads that list.
 */
export function ArchivedClassesSection({ listKey, onRestored }: { listKey: number; onRestored: () => void }) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const caps = setupCapabilities();
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localKey, setLocalKey] = useState(0);
  const { data, loading, error } = useAsync(
    () => (caps.restoreClass && open ? fetchArchivedClasses(tenant.id) : Promise.resolve(null)),
    [tenant.id, open, listKey, localKey, caps.restoreClass],
    { cache: false },
  );
  if (!caps.restoreClass) return null;

  async function restore(c: ClassGroup) {
    if (!(await confirmDialog(restoreClassConfirm(c.name)))) return;
    setBusyId(c.id);
    try {
      await restoreClass(c.id);
    } catch (err) {
      toast(`Could not restore ${c.name}: ${reasonOf(err)}`, "error");
      return;
    } finally {
      setBusyId(null);
    }
    toast(`${c.name} restored. ${RESTORED_CLASS_NOTE}`);
    setLocalKey((k) => k + 1);
    onRestored();
  }

  return (
    <Disclosure label={archivedClassesLabel(open && data ? data.length : null)} open={open} onToggle={() => setOpen((v) => !v)}>
      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load the archived classes: {error.message}</p>
      ) : loading && !data ? (
        <p className="text-[12.5px] text-ink-muted">Loading…</p>
      ) : (
        <ArchivedClassesView classes={data ?? []} busyId={busyId} onRestore={(c) => void restore(c)} />
      )}
    </Disclosure>
  );
}

/** The archived subjects under the Subjects list: read-only, so a code that is still taken can be explained. */
export function ArchivedSubjectsSection({ listKey }: { listKey: number }) {
  const { tenant } = useTenantSession();
  const caps = setupCapabilities();
  const [open, setOpen] = useState(false);
  const { data, loading, error } = useAsync(
    () => (caps.archiveSubject && open ? fetchArchivedSubjects(tenant.id) : Promise.resolve(null)),
    [tenant.id, open, listKey, caps.archiveSubject],
    { cache: false },
  );
  if (!caps.archiveSubject) return null;
  return (
    <Disclosure label={archivedSubjectsLabel(open && data ? data.length : null)} open={open} onToggle={() => setOpen((v) => !v)}>
      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load the archived subjects: {error.message}</p>
      ) : loading && !data ? (
        <p className="text-[12.5px] text-ink-muted">Loading…</p>
      ) : (
        <ArchivedSubjectsView subjects={data ?? []} />
      )}
    </Disclosure>
  );
}

/**
 * "The terms of this year" with Archive on each but the current one, inside the term step of School settings. `listKey` changes when a term
 * was started above; `onArchived` reloads the checklist.
 */
export function TermsOfYearSection({ listKey, onArchived }: { listKey: number; onArchived: () => void }) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const caps = setupCapabilities();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localKey, setLocalKey] = useState(0);
  const { data } = useAsync<Term[]>(
    () => (caps.archiveTerm ? fetchCurrentYearTerms(tenant.id) : Promise.resolve([])),
    [tenant.id, listKey, localKey, caps.archiveTerm],
    { cache: false },
  );
  if (!caps.archiveTerm || !data || data.length === 0) return null;

  async function archive(t: Term) {
    if (!(await confirmDialog(archiveTermConfirm(t.name)))) return;
    setBusyId(t.id);
    try {
      await archiveTerm(tenant.id, t.id);
    } catch (err) {
      // The API says why in its own words: the current term, or what is recorded against the term.
      toast(`Could not archive ${t.name}: ${reasonOf(err)}`, "error");
      return;
    } finally {
      setBusyId(null);
    }
    toast(`${t.name} archived.`);
    setLocalKey((k) => k + 1);
    onArchived();
  }

  return <TermsOfYearView terms={data} busyId={busyId} onArchive={(t) => void archive(t)} />;
}
