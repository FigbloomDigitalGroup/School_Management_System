import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  apiAssignStopsToBand, apiCreateFareBand, apiListFareBands, apiListStopsWithBands, apiUpdateFareBand, formatMoney, listRoutes, userMessage,
  type ApiFareBand, type ApiTransportStop,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { TextArea, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import {
  BLOCKS_BILLING_NOTE, PRICE_CHANGE_NOTE, assignmentMessage, assignmentPlan, bandChange, bandOptionLabel, emptyBandForm, formFromBand, groupStops, newBandInput,
  priceLine, sortBands, stopEntries, stopsWithoutBand, toggleGroup, type BandForm, type BandFormErrors, type RouteAssignmentResult,
} from "./TransportPricesView";

const pricesKey = (tenantId: string, ...parts: string[]) => [tenantId, "transport-prices", ...parts].join(":");
const CHECKBOX_STYLE = { accentColor: "#17402A" };

/**
 * Transport prices (admin/transport-prices, API build; opened from Fee structure and from Fleet): the school's fare bands (the price list a
 * transport fee bills from), and every route's stops grouped by band, the stops with no band on top, with a bulk "put these stops in a band".
 * A rider is billed the price of their stop's band for their trip type, so a rider with no priced stop blocks billing; the screen says so.
 * Reading and changing fare bands needs the Fees right and putting stops in a band needs the Transport right: the API decides, and its
 * refusal is shown as it is said.
 */
export function TransportPrices() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const money = (cents: number) => formatMoney(cents, tenant.country);

  const onQ = useQuery(pricesKey(tenant.id, "bands", "on"), () => apiListFareBands(tenant.id, true), { staleTime: 0 });
  const offQ = useQuery(pricesKey(tenant.id, "bands", "off"), () => apiListFareBands(tenant.id, false), { staleTime: 0 });
  const routesQ = useQuery(pricesKey(tenant.id, "routes"), () => listRoutes(tenant.id), { staleTime: 0 });
  const routes = useMemo(() => (routesQ.data ?? []).filter((r) => r.active).map((r) => ({ id: r.id, name: r.name })), [routesQ.data]);
  const stopsQ = useQuery(
    routesQ.data ? pricesKey(tenant.id, "stops", routes.map((r) => r.id).join(",")) : null,
    async () => new Map<string, ApiTransportStop[]>(await Promise.all(routes.map(async (r) => [r.id, await apiListStopsWithBands(r.id, tenant.id)] as const))),
    { staleTime: 0 },
  );

  const bands = useMemo(() => sortBands([...(onQ.data ?? []), ...(offQ.data ?? [])]), [onQ.data, offQ.data]);
  const entries = useMemo(() => (stopsQ.data ? stopEntries(routes, stopsQ.data) : []), [routes, stopsQ.data]);
  const groups = useMemo(() => groupStops(entries, bands), [entries, bands]);

  const [editing, setEditing] = useState<{ band: ApiFareBand | null } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [targetBand, setTargetBand] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const refresh = () => invalidate(pricesKey(tenant.id, ""));

  async function toggleActive(band: ApiFareBand) {
    if (band.active && band.stop_count > 0) {
      const ok = await confirmDialog({
        title: `Switch off ${band.name}?`,
        body: `${band.stop_count} stop${band.stop_count === 1 ? " is" : "s are"} still in it. Their riders cannot be priced while the band is off, so billing a term is refused until those stops are moved to another band.`,
        confirmLabel: "Switch off",
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await apiUpdateFareBand(band.id, { active: !band.active }, tenant.id);
      refresh();
      toast(band.active ? `${band.name} switched off.` : `${band.name} switched on.`);
    } catch (err) {
      toast(`Could not change ${band.name}: ${userMessage(err)}`, "error");
    }
  }

  async function assign(bandId: string | null) {
    const plan = assignmentPlan(entries, selected, bandId);
    const bandName = bandId === null ? null : bands.find((b) => b.id === bandId)?.name ?? "the band";
    if (plan.length === 0) {
      setNotice({ tone: "ok", text: selected.size === 0 ? "Tick the stops first." : "Nothing to change: the stops are already there." });
      return;
    }
    setBusy(true);
    setNotice(null);
    const results: RouteAssignmentResult[] = [];
    // one route at a time: the API's stop editor works on one route's whole list, and a failure names its route
    for (const p of plan) {
      try {
        await apiAssignStopsToBand(p.routeId, p.changes, tenant.id);
        results.push({ routeName: p.routeName, count: p.changes.length, error: null });
      } catch (err) {
        results.push({ routeName: p.routeName, count: p.changes.length, error: userMessage(err) });
      }
    }
    setBusy(false);
    const message = assignmentMessage(results, bandName);
    setNotice(message);
    if (message.tone === "ok") setSelected(new Set());
    refresh();
  }

  const error = onQ.error ?? offQ.error ?? routesQ.error ?? stopsQ.error;
  const loading = onQ.loading || offQ.loading || routesQ.loading || (routesQ.data !== undefined && stopsQ.loading);
  const noBand = stopsWithoutBand(entries);
  const switchedOn = bands.filter((b) => b.active);

  return (
    <>
      <PageHead
        eyebrow="Fees · Transport"
        title="Transport prices"
        blurb="Fare bands are the price list for school transport. Every stop is put in a band, and a rider is billed their stop's band price."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure`)}>Back to Fee structure</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/transport-report`)}>Transport report</Button>
            <Button variant="accent" onClick={() => setEditing({ band: null })} disabled={!onQ.data || !offQ.data}>Add a fare band</Button>
          </>
        }
      />

      <div className="grid gap-5 px-7 py-6">
        <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[13px] leading-relaxed">{BLOCKS_BILLING_NOTE}</p>

        {error && (
          <SectionError boxed what="load the transport prices" error={error} onRetry={() => { onQ.retry(); offQ.retry(); routesQ.retry(); stopsQ.retry(); }} />
        )}
        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && (
          <>
            <section aria-label="Fare bands" className="grid gap-2">
              <h2 className="text-[13.5px] font-semibold">Fare bands</h2>
              {bands.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-sunken px-4 py-3">
                  <p className="text-[13px] leading-relaxed">No fare bands yet. Add the first one, for example Zone A, with its two-way price.</p>
                  <Button variant="accent" onClick={() => setEditing({ band: null })}>Add a fare band</Button>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line bg-white">
                  <table className="w-full min-w-[640px] border-collapse text-left text-[13px]">
                    <thead>
                      <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                        <th scope="col" className="px-4 py-2.5">Band</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Two way</th>
                        <th scope="col" className="px-3 py-2.5 text-right">One way</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Stops</th>
                        <th scope="col" className="px-4 py-2.5 text-right"><span className="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {bands.map((b) => (
                        <tr key={b.id} className="border-b border-line-soft align-top last:border-0">
                          <th scope="row" className="px-4 py-2.5 font-normal">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="font-medium">{b.name}</span>
                              {!b.active && <Badge tone="warn">Switched off</Badge>}
                            </div>
                            {b.areas && <div className="mt-0.5 text-[11.5px] text-ink-faint">{b.areas}</div>}
                          </th>
                          <td className="px-3 py-2.5 text-right font-mono text-[12.5px]">{money(b.two_way_minor)}</td>
                          <td className="px-3 py-2.5 text-right font-mono text-[12.5px]">
                            {b.one_way_minor === null ? <span className="font-sans text-ink-faint">None</span> : money(b.one_way_minor)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono text-[12.5px]">{b.stop_count.toLocaleString()}</td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right">
                            <button type="button" onClick={() => setEditing({ band: b })} aria-label={`Edit ${b.name}`} className="text-[12px] font-semibold text-forest hover:underline">Edit</button>
                            <button type="button" onClick={() => void toggleActive(b)} aria-label={`${b.active ? "Switch off" : "Switch on"} ${b.name}`} className="ml-3 text-[12px] font-semibold text-warn-ink hover:underline">
                              {b.active ? "Switch off" : "Switch on"}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="border-t border-line-soft px-4 py-2.5 text-[11.5px] leading-relaxed text-ink-faint">
                    {PRICE_CHANGE_NOTE} A band with no one-way price cannot bill a one-way rider. A band is never deleted: switch it off when it is no longer used.
                  </p>
                </div>
              )}
            </section>

            <section aria-label="Stops by band" className="grid gap-3">
              <h2 className="text-[13.5px] font-semibold">Stops by band</h2>
              {routes.length === 0 ? (
                <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
                  The school has no routes yet. Add routes and their stops under{" "}
                  <Link to={`/s/${tenant.slug}/admin/fleet`} className="font-semibold text-forest hover:underline">Fleet</Link>, then put the stops in bands here.
                </p>
              ) : entries.length === 0 ? (
                <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
                  The routes have no stops yet. Add stops under{" "}
                  <Link to={`/s/${tenant.slug}/admin/fleet`} className="font-semibold text-forest hover:underline">Fleet</Link>.
                </p>
              ) : (
                <>
                  <p className={`text-[12.5px] ${noBand > 0 ? "font-semibold text-warn-ink" : "text-ink-muted"}`}>
                    {noBand > 0
                      ? `${noBand.toLocaleString()} stop${noBand === 1 ? " has" : "s have"} no band. Riders at ${noBand === 1 ? "it" : "them"} cannot be billed transport.`
                      : "Every stop has a band."}
                  </p>

                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-white px-3.5 py-2.5" role="group" aria-label="Put the ticked stops in a band">
                    <span className="text-[12.5px] font-semibold">{selected.size.toLocaleString()} stop{selected.size === 1 ? "" : "s"} ticked</span>
                    <select
                      aria-label="Band for the ticked stops"
                      value={targetBand}
                      onChange={(e) => setTargetBand(e.target.value)}
                      className="min-w-[220px] rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]"
                    >
                      <option value="">Choose a band…</option>
                      {switchedOn.map((b) => <option key={b.id} value={b.id}>{bandOptionLabel(b, money)}</option>)}
                    </select>
                    <Button variant="accent" onClick={() => void assign(targetBand)} disabled={busy || targetBand === "" || selected.size === 0}>
                      {busy ? "Saving…" : "Put in band"}
                    </Button>
                    <Button onClick={() => void assign(null)} disabled={busy || selected.size === 0}>Take out of band</Button>
                    {selected.size > 0 && <button type="button" onClick={() => setSelected(new Set())} className="text-[12px] font-semibold text-forest hover:underline">Clear ticks</button>}
                  </div>
                  {notice && (
                    <p role={notice.tone === "error" ? "alert" : "status"} className={`rounded-lg border px-3 py-2.5 text-[12.5px] ${notice.tone === "error" ? "border-warn-ink/30 bg-warn-ink/5 text-warn-ink" : "border-line bg-sunken"}`}>
                      {notice.text}
                    </p>
                  )}

                  <div className="grid gap-3">
                    {groups.map((g) => {
                      const all = g.stops.every((s) => selected.has(s.key));
                      const band = g.bandId === null ? null : bands.find((b) => b.id === g.bandId) ?? null;
                      return (
                        <section key={g.key} aria-label={g.title} className={`overflow-hidden rounded-lg border bg-white ${g.kind === "none" ? "border-warn-ink/40" : "border-line"}`}>
                          <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-soft bg-page px-4 py-2">
                            <input
                              type="checkbox"
                              checked={all}
                              onChange={(e) => setSelected((s) => toggleGroup(s, g, e.target.checked))}
                              aria-label={`Tick every stop under ${g.title}`}
                              style={CHECKBOX_STYLE}
                            />
                            <h3 className="text-[12.5px] font-semibold">{g.title} <span className="font-normal text-ink-faint">({g.stops.length.toLocaleString()})</span></h3>
                            {g.kind === "off" && <Badge tone="warn">Switched off: riders here cannot be priced</Badge>}
                            {band && g.kind !== "off" && <span className="text-[11.5px] text-ink-faint">{priceLine(band, money)}</span>}
                          </header>
                          <ul>
                            {g.stops.map((s) => (
                              <li key={s.key} className="flex items-center gap-3 border-b border-line-soft px-4 py-1.5 text-[13px] last:border-0">
                                <input
                                  type="checkbox"
                                  checked={selected.has(s.key)}
                                  onChange={(e) => setSelected((cur) => { const next = new Set(cur); if (e.target.checked) next.add(s.key); else next.delete(s.key); return next; })}
                                  aria-label={`Tick ${s.name} on ${s.routeName}`}
                                  style={CHECKBOX_STYLE}
                                />
                                <span className="w-6 shrink-0 text-right font-mono text-[11.5px] text-ink-faint">{s.sequence}</span>
                                <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
                                <span className="shrink-0 text-[11.5px] text-ink-faint">{s.routeName}</span>
                              </li>
                            ))}
                          </ul>
                        </section>
                      );
                    })}
                  </div>
                </>
              )}
            </section>
          </>
        )}
      </div>

      {editing && onQ.data && offQ.data && (
        <BandFormModal
          key={editing.band?.id ?? "new"}
          tenantId={tenant.id}
          band={editing.band}
          bands={bands}
          onClose={() => setEditing(null)}
          onSaved={(message) => { setEditing(null); refresh(); toast(message); }}
        />
      )}
    </>
  );
}

/**
 * Add a fare band, or change one: its name, the areas it covers (for reference), its two-way price and an optional one-way price, in whole
 * shillings. What is checked here is what the API checks as well; its answer is shown in the form when it still refuses.
 */
function BandFormModal({ tenantId, band, bands, onClose, onSaved }: {
  tenantId: string;
  /** The band being changed; null adds a new one. */
  band: ApiFareBand | null;
  bands: ApiFareBand[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [form, setForm] = useState<BandForm>(() => (band ? formFromBand(band) : emptyBandForm()));
  const [errors, setErrors] = useState<BandFormErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const change = (patch: Partial<BandForm>) => setForm((f) => ({ ...f, ...patch }));

  async function save() {
    setFailure(null);
    setSaving(true);
    try {
      if (band === null) {
        const made = newBandInput(form, bands);
        if (!made.ok) { setErrors(made.errors); return; }
        setErrors({});
        await apiCreateFareBand(made.input, tenantId);
        onSaved(`${made.input.name} added.`);
        return;
      }
      const changed = bandChange(band, form, bands);
      if (!changed.ok) { setErrors(changed.errors); return; }
      setErrors({});
      if (changed.change === null) { onSaved("Nothing was changed."); return; }
      await apiUpdateFareBand(band.id, changed.change, tenantId);
      onSaved(`${form.name.trim()} saved.`);
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Transport prices"
      title={band ? `Edit ${band.name}` : "Add a fare band"}
      blurb={PRICE_CHANGE_NOTE}
      width={560}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : band ? "Save band" : "Add band"}</Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        {failure && <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{failure}</p>}
        <TextField id="band-name" label="Name" value={form.name} maxLength={80} placeholder="e.g. Zone A" error={errors.name} onChange={(e) => change({ name: e.target.value })} />
        <TextArea id="band-areas" label="Areas it covers" value={form.areas} maxLength={1000} placeholder="e.g. Westlands, Parklands, Highridge" error={errors.areas} hint="For reference only: stops are put in a band on this screen, not by area." onChange={(e) => change({ areas: e.target.value })} />
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField id="band-two-way" label="Two way price" value={form.twoWay} inputMode="numeric" mono placeholder="e.g. 5000" error={errors.twoWay} hint="Whole shillings, for one term (or one month on a per-month fee)." onChange={(e) => change({ twoWay: e.target.value })} />
          <TextField id="band-one-way" label="One way price (optional)" value={form.oneWay} inputMode="numeric" mono placeholder="Leave blank for none" error={errors.oneWay} hint="Blank: a one-way rider on this band cannot be billed." onChange={(e) => change({ oneWay: e.target.value })} />
        </div>
      </div>
    </Modal>
  );
}
