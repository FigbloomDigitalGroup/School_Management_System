import { useState, type FormEvent } from "react";
import { declarePlatformIncident, fetchPlatformIncidents, fetchPlatformUsage, resolvePlatformIncident } from "@figbloom/shared";
// Every money() call in this file is Figbloom's own platform billing (MRR,
// plan price, invoices) — always "KE", a deliberate business-currency
// choice independent of which country a billed school operates in.
import type { IncidentSeverity, IncidentStatus } from "@figbloom/shared";
import { Badge, Cell, Mono, RecordsPage, type RecordsSpec, type Tone } from "./RecordsPage";
import { Button } from "../../components/ui/Button";
import { SelectField, TextArea, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { PageHead } from "../../components/ConsoleShell";
import { Skeleton } from "../../components/ui/Skeleton";
import { useToast, type ToastFn } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";

/**
 * The seven cross-tenant console pages. Each is data plus copy — the layout
 * comes from RecordsPage, so they stay consistent as more are added.
 *
 * Usage, Impersonation, Audit, Incidents, Subscriptions, and Invoices are all
 * backed by real tables now (see 20260914000000_platform_ops_tables.sql for
 * the last three). Health stays illustrative — it would need real uptime/
 * latency monitoring this project has no infrastructure for at all, and
 * that's still a product decision, not a coding task.
 *
 * Incidents and Invoices have no automated process writing to them (unlike
 * audit_events, which other flows insert into) — staff declare an incident
 * or record an invoice by hand, and mark it resolved/paid by hand too.
 */

/** First load only: callers check `!data` (not `loading`), so a reload after
 *  "Check now" or a save keeps the page up, and `error` is checked first
 *  because a failed fetch also leaves `data` null. */
function RecordsLoading({ eyebrow, title }: { eyebrow: string; title: string }) {
  return (
    <>
      <PageHead eyebrow={eyebrow} title={title} />
      <div className="grid gap-3 px-7 py-6" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
        {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-20 rounded-lg" />)}
      </div>
    </>
  );
}

function RecordsError({ eyebrow, title, message }: { eyebrow: string; title: string; message: string }) {
  return (
    <>
      <PageHead eyebrow={eyebrow} title={title} />
      <div className="px-7 py-6">
        <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
          <span aria-hidden>✕</span>Could not load: {message}
        </p>
      </div>
    </>
  );
}

const t = (s: string, sub?: string) => <Cell sub={sub}>{s}</Cell>;
const m = (s: string) => <Mono>{s}</Mono>;

/** "14 Sep, 09:40" — used for anything with a time (sessions, audit events, incidents). */
function fmtWhen(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function Usage() {
  const { data, error } = useAsync(() => fetchPlatformUsage(), []);
  if (error) return <RecordsError eyebrow="Platform · current term" title="Usage & capacity" message={error.message} />;
  if (!data) return <RecordsLoading eyebrow="Platform · current term" title="Usage & capacity" />;

  const totalLicensed = data.reduce((a, r) => a + r.tenant.licensed_seats, 0);
  const totalInUse = data.reduce((a, r) => a + r.inUse, 0);
  const overLicence = data.filter((r) => r.tenant.licensed_seats > 0 && r.inUse > r.tenant.licensed_seats);
  const activeSchools = data.filter((r) => r.tenant.status === "active").length;

  const spec: RecordsSpec = {
    eyebrow: "Platform · current term",
    title: "Usage & capacity",
    blurb: "Seats in use against what each school licensed. Well over is an upsell conversation; well under is a churn signal.",
    stats: [
      { label: "Licensed seats", value: totalLicensed.toLocaleString(), sub: `across ${activeSchools} active schools` },
      { label: "Seats in use", value: totalInUse.toLocaleString(), sub: totalLicensed > 0 ? `${Math.round((totalInUse / totalLicensed) * 100)}% utilisation` : "no seats licensed yet" },
      { label: "Over licence", value: String(overLicence.length), sub: "schools exceeding their plan", alarming: overLicence.length > 0 },
      { label: "Schools", value: String(data.length), sub: `${activeSchools} active` },
    ],
    columns: [
      { key: "school", header: "School", width: "1.6fr" },
      { key: "lic", header: "Licensed", align: "right" },
      { key: "use", header: "In use", align: "right" },
      { key: "util", header: "Utilisation", align: "right" },
      { key: "signal", header: "Signal", width: "0.9fr" },
    ],
    chips: [
      { label: "All" },
      { label: "Over licence", match: ["over", "never"] },
      { label: "Under 50%", match: ["under", "never"] },
    ],
    minWidth: "780px",
    rows: data.map((r) => {
      const pct = r.tenant.licensed_seats > 0 ? Math.round((r.inUse / r.tenant.licensed_seats) * 100) : 0;
      const tag = r.inUse === 0 ? "never" : pct > 100 ? "over" : pct < 50 ? "under" : "ok";
      const label = tag === "never" ? "Never used" : tag === "over" ? "Over licence" : tag === "under" ? "Under 50%" : "Healthy";
      return {
        id: r.tenant.id,
        tags: [tag],
        cells: [
          t(r.tenant.name, "/s/" + r.tenant.slug), m(r.tenant.licensed_seats.toLocaleString()), m(r.inUse.toLocaleString()),
          <span className="font-mono text-[12.5px] font-medium" style={{ color: tag === "ok" ? undefined : "#B8460A" }}>{pct}%</span>,
          <Badge tone={tag === "ok" ? "ok" : tag === "under" ? "muted" : "warn"}>{label}</Badge>,
        ],
      };
    }),
  };
  return <RecordsPage spec={spec} />;
}

const SEVERITY_TONE: Record<IncidentSeverity, Tone> = { "SEV-1": "warn", "SEV-2": "warn", "SEV-3": "muted" };
const INCIDENT_STATUS: Record<IncidentStatus, { label: string; tone: Tone }> = {
  investigating: { label: "Investigating", tone: "warn" },
  fix_in_review: { label: "Fix in review", tone: "info" },
  resolved: { label: "Resolved", tone: "ok" },
};

export function Incidents() {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data, error } = useAsync(() => fetchPlatformIncidents(), [reloadKey]);
  const [declaring, setDeclaring] = useState(false);
  const reload = () => setReloadKey((k) => k + 1);

  if (error) return <RecordsError eyebrow="Support · open and recent" title="Incidents" message={error.message} />;
  if (!data) return <RecordsLoading eyebrow="Support · open and recent" title="Incidents" />;

  const open = data.filter((i) => i.status !== "resolved");
  const affectedInOpen = open.reduce((a, i) => a + i.affected_schools, 0);
  const resolvedMinutes = data
    .filter((i) => i.resolved_at)
    .map((i) => (new Date(i.resolved_at!).getTime() - new Date(i.opened_at).getTime()) / 60000);
  const meanFix = resolvedMinutes.length ? Math.round(resolvedMinutes.reduce((a, b) => a + b, 0) / resolvedMinutes.length) : null;
  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
  const sev1Recent = data.filter((i) => i.severity === "SEV-1" && new Date(i.opened_at) >= ninetyDaysAgo).length;

  async function resolveIncident(id: string) {
    try {
      await resolvePlatformIncident(id);
    } catch (err) {
      toast(`Could not resolve that incident: ${err instanceof Error ? err.message : "try again"}`, "error");
      return;
    }
    toast("Incident resolved.");
    reload();
  }

  const spec: RecordsSpec = {
    eyebrow: "Support · open and recent",
    title: "Incidents",
    blurb: "Severity is judged by what the school could not do, not by which service broke.",
    stats: [
      { label: "Open", value: String(open.length), sub: open.length ? `affecting ${affectedInOpen} schools` : "none right now", alarming: open.length > 0 },
      { label: "Mean time to fix", value: meanFix !== null ? `${meanFix} min` : "—", sub: "among resolved incidents" },
      { label: "Schools affected", value: String(affectedInOpen), sub: "in the open incidents" },
      { label: "Sev-1, last 90 days", value: String(sev1Recent), sub: "declared" },
    ],
    actions: [{ label: "Declare incident", primary: true, onClick: () => setDeclaring(true) }],
    columns: [
      { key: "sev", header: "Sev", width: "0.6fr" },
      { key: "what", header: "Incident", width: "2fr" },
      { key: "aff", header: "Affected", align: "right" },
      { key: "when", header: "Opened", align: "right" },
      { key: "status", header: "Status", width: "1.2fr" },
    ],
    chips: [
      { label: "All" },
      { label: "Open", match: ["investigating", "fix_in_review"] },
      { label: "Resolved", match: ["resolved"] },
    ],
    minWidth: "860px",
    empty: {
      title: "No incidents declared",
      body: "Nothing has been logged yet — that's a good sign. Declare one the moment something breaks so schools and staff have a record of it.",
      action: <Button variant="accent" onClick={() => setDeclaring(true)}>Declare incident</Button>,
    },
    rows: data.map((i) => {
      const meta = INCIDENT_STATUS[i.status];
      return {
        id: i.id,
        tags: [i.status],
        cells: [
          <Badge tone={SEVERITY_TONE[i.severity]}>{i.severity}</Badge>,
          t(i.title, i.summary), m(String(i.affected_schools)),
          <span className="font-mono text-[12.5px] text-ink-muted">{fmtWhen(i.opened_at)}</span>,
          i.status === "resolved" ? <Badge tone="ok">Resolved</Badge> : (
            <div className="flex items-center justify-between gap-2">
              <Badge tone={meta.tone}>{meta.label}</Badge>
              <button type="button" onClick={() => void resolveIncident(i.id)} className="text-[11.5px] font-semibold text-leaf hover:underline">
                Resolve
              </button>
            </div>
          ),
        ],
      };
    }),
  };
  return (
    <>
      <RecordsPage spec={spec} />
      {declaring && (
        <DeclareIncidentModal
          onClose={() => setDeclaring(false)}
          onDeclared={() => { setDeclaring(false); reload(); }}
          toast={toast}
        />
      )}
    </>
  );
}

function DeclareIncidentModal({ onClose, onDeclared, toast }: {
  onClose: () => void; onDeclared: () => void; toast: ToastFn;
}) {
  const [severity, setSeverity] = useState<IncidentSeverity>("SEV-2");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [affectedSchools, setAffectedSchools] = useState("0");
  const [saving, setSaving] = useState(false);

  async function declare() {
    if (!title.trim() || !summary.trim()) { toast("Give the incident a title and describe what schools could not do.", "error"); return; }
    setSaving(true);
    try {
      await declarePlatformIncident({
        severity, title: title.trim(), summary: summary.trim(),
        affected_schools: Math.max(0, Number(affectedSchools) || 0),
      });
      toast("Incident declared.");
      onDeclared();
    } catch (err) {
      toast(err instanceof Error ? `Could not declare the incident: ${err.message}` : "Could not declare the incident.", "error");
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void declare();
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Incidents"
      title="Declare an incident"
      footNote="Schools and staff can act on this the moment it's declared."
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void declare()} disabled={saving}>{saving ? "Declaring…" : "Declare incident"}</Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="grid gap-3.5">
        <div className="grid gap-3.5 sm:grid-cols-2">
          <SelectField
            id="severity" label="Severity" value={severity}
            onChange={(e) => setSeverity(e.target.value as IncidentSeverity)}
            options={[
              { value: "SEV-1", label: "SEV-1 — critical, most schools affected" },
              { value: "SEV-2", label: "SEV-2 — degraded, some schools affected" },
              { value: "SEV-3", label: "SEV-3 — minor, workaround exists" },
            ]}
          />
          <TextField
            id="affected" label="Schools affected" mono inputMode="numeric"
            value={affectedSchools} onChange={(e) => setAffectedSchools(e.target.value)}
          />
        </div>
        <TextField id="title" label="Incident" placeholder="e.g. Attendance sync backlog on the Rift Valley edge" value={title} onChange={(e) => setTitle(e.target.value)} />
        <TextArea
          id="summary" label="What schools could not do" placeholder="e.g. Teachers see yesterday's roster until the queue drains"
          value={summary} onChange={(e) => setSummary(e.target.value)}
        />
      </form>
    </Modal>
  );
}
