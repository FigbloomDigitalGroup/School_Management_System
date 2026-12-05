import { useEffect, useState } from "react";
import {
  apiFetchNextYearSetup, apiSetUpNextYear, classesToMake, levelsForTenant, nextYearNameProblems, userMessage,
  type ApiNextYearSetup, type NextYearChoice, type Tenant,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { NEXT_YEAR_BLURB, SetUpNextYearDone, SetUpNextYearView, type NextYearViewRow } from "./SetUpNextYearView";

/**
 * The "Set up next year" window on the API build (Classes page). On the API a class belongs to one academic year and a learner can only be
 * promoted into a class of a LATER year, so this makes next year's classes from this year's: the year (not current) if the school has none, then
 * the ticked classes one by one. It changes nothing for this year and touches no learner, teacher, subject or timetable. If the API refuses part-way
 * the window says how many were made, shows them as "Already made" and Apply makes the rest.
 */
export function SetUpNextYear({ tenantId, tenantLevel, onClose, onDone }: {
  tenantId: string;
  tenantLevel: Tenant["level"];
  onClose: () => void;
  /** Told once the classes are made, so the page can refresh its note. The window stays open to say what to do next. */
  onDone: () => void;
}) {
  const toast = useToast();
  const [setup, setSetup] = useState<ApiNextYearSetup | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // What the person changed, by the id of this year's class. It survives a re-read, so a refused Apply does not lose the names typed.
  const [edits, setEdits] = useState<Map<string, Partial<NextYearChoice>>>(new Map());
  const [progress, setProgress] = useState<{ made: number; total: number } | null>(null);
  const [done, setDone] = useState<{ label: string; made: number; yearMade: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    apiFetchNextYearSetup(tenantId, levelsForTenant(tenantLevel))
      .then((s) => { if (alive) { setSetup(s); setError(null); } })
      .catch((err: Error) => { if (alive) setError(err); });
    return () => { alive = false; };
  }, [tenantId, tenantLevel, reloadKey]);

  const rows = setup?.rows ?? [];
  const choices = new Map<string, NextYearChoice>(rows.map((r) => [
    r.sourceId,
    { name: edits.get(r.sourceId)?.name ?? (r.kind === "new" ? r.name : ""), checked: edits.get(r.sourceId)?.checked ?? true },
  ]));
  const problems = setup?.target ? nextYearNameProblems(rows, choices, setup.madeNames, setup.target.label) : new Map<string, string>();
  const viewRows: NextYearViewRow[] = rows.map((row) => ({ row, name: choices.get(row.sourceId)!.name, checked: choices.get(row.sourceId)!.checked, problem: problems.get(row.sourceId) ?? null }));
  const toMake = classesToMake(rows, choices);
  const saving = progress !== null;

  function change(sourceId: string, patch: Partial<NextYearChoice>) {
    setEdits((m) => new Map(m).set(sourceId, { ...m.get(sourceId), ...patch }));
  }

  async function apply() {
    if (!setup?.target || toMake.length === 0 || problems.size > 0 || saving) return;
    setProgress({ made: 0, total: toMake.length });
    try {
      const out = await apiSetUpNextYear(
        tenantId, setup.target.number,
        toMake.map((c) => ({ name: c.name, level: c.level, formLevel: c.formLevel, pathway: c.pathway, stream: c.stream, room: c.room, classTeacherId: null })),
        (made, total) => setProgress({ made, total }),
      );
      toast(`${out.classesMade} class${out.classesMade === 1 ? "" : "es"} made in ${out.year.label}.`);
      setDone({ label: out.year.label, made: out.classesMade, yearMade: out.yearMade });
      onDone();
    } catch (err) {
      // The API's own sentence, or the count of what was made before it refused. Read again so what was made shows as "Already made".
      toast(userMessage(err), "error");
      setReloadKey((k) => k + 1);
      onDone();
    } finally {
      setProgress(null);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Classes"
      title="Set up next year"
      blurb={NEXT_YEAR_BLURB}
      width={760}
      actions={done ? <Button variant="accent" onClick={onClose}>Close</Button> : (
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="accent" onClick={() => void apply()} disabled={!setup?.target || toMake.length === 0 || problems.size > 0 || saving}>
            {progress ? `Making classes… ${progress.made} of ${progress.total}` : "Apply"}
          </Button>
        </>
      )}
    >
      {done ? (
        <SetUpNextYearDone label={done.label} made={done.made} yearMade={done.yearMade} />
      ) : error ? (
        <p role="alert" className="text-[12.5px] text-warn-ink">Could not load the classes: {userMessage(error)}</p>
      ) : !setup ? (
        <TableSkeleton rows={6} />
      ) : (
        <SetUpNextYearView
          currentLabel={setup.currentYear?.label ?? null}
          target={setup.target}
          madeCount={setup.madeCount}
          rows={viewRows}
          disabled={saving}
          onName={(id, name) => change(id, { name })}
          onTick={(id, checked) => change(id, { checked })}
        />
      )}
    </Modal>
  );
}
