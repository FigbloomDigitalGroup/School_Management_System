import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { adminAccessFor, mayOpenAdminPage, peopleCapabilities, type Route, type Vehicle } from "@figbloom/shared";
import { acknowledgeAlert, apiListStopsWithBands, archiveRoute, assignDriver, FLEET_ALERT_LABEL, createRoute, createVehicle, fleetCapabilities, formatMoney, listAlerts, listAssignments, listDrivers, listRouteStops, listRoutes, listVehicles, listBusesOnRoutes, type BusOnRoute, replaceRouteStops, subscribeVehicleAlerts, updateRoute, type AlertRow, type AssignmentRow, type DriverOption } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { FleetLiveMap } from "../../components/fleet/FleetLiveMap";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Cell, DataTable, Mono } from "../../components/ui/DataTable";
import { TextArea, TextField } from "../../components/ui/Field";
import { confirmDialog } from "../../components/ui/Confirm";
import { Modal } from "../../components/ui/Modal";
import { Skeleton, TableSkeleton } from "../../components/ui/Skeleton";
import { StatRow } from "../../components/ui/StatCard";
import { useToast, type ToastFn } from "../../components/ui/Toast";
import { useTenantSession } from "../../lib/sessionContext";
import { useAsync } from "../../lib/useAsync";
import { TripHistory } from "./TripHistory";
import { RouteRiderTrips } from "../../components/fleet/RouteRiderTrips";
import { loadAllFareBands } from "../../components/fleet/fareBandLoad";
import { LiveBusRiders } from "../../components/fleet/LiveBusRiders";
import { bandPickerOptions, bandToSend } from "./TransportPricesView";
import { ImportLearnerUpdatesModal } from "./ImportLearnerUpdatesModal";
import { resultMessage as learnerUpdatesResultMessage } from "./LearnerUpdatesImportView";
import { archiveRouteConfirm, routeEdits } from "./RouteEditArchiveView";

interface FleetData {
  vehicles: Vehicle[];
  routes: Route[];
  drivers: DriverOption[];
  assignments: AssignmentRow[];
  alerts: AlertRow[];
  buses: BusOnRoute[];
}

async function fetchFleet(tenantId: string): Promise<FleetData> {
  const [vehicles, routes, drivers, assignments, alerts, buses] = await Promise.all([
    listVehicles(tenantId),
    listRoutes(tenantId),
    listDrivers(tenantId),
    // The new system has no read of who drives which vehicle: the table, the stat and "Currently ..." are left out there.
    fleetCapabilities().assignments ? listAssignments(tenantId) : Promise.resolve([] as AssignmentRow[]),
    listAlerts(tenantId),
    listBusesOnRoutes(tenantId),
  ]);
  return { vehicles, routes, drivers, assignments, alerts, buses };
}

function fmtLastSeen(iso: string | null): string {
  if (!iso) return "Not reporting yet";
  return `Last seen ${new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}`;
}

function fmtAlertTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * Fleet tracking: admin CRUD (vehicles, routes and stops, who's driving what),
 * phase 3's live map, and phase 5's alerts — speeding or off-route is caught
 * server-side by a trigger on every incoming ping (see
 * supabase/migrations/20260903000007_fleet_alerts.sql), not computed here, so
 * this screen only ever displays and acknowledges what the database already
 * decided. New alerts stream in over Realtime without a refresh.
 */
export function Fleet() {
  const toast = useToast();
  const navigate = useNavigate();
  const caps = fleetCapabilities();
  const { profile, tenant, adminAreas, actingForTenant, delegatedOrgConsole } = useTenantSession();
  // Importing riders is the learner import's right, so it is offered to exactly the people the People page offers its imports to.
  const access = adminAccessFor(profile.role, adminAreas, actingForTenant, delegatedOrgConsole);
  const mayImport = peopleCapabilities().importByAreaHolders || access === "all";
  // Import from the old system is a People page: the riders dialog offers it (for the old system's transport report) only to those who may open it.
  const mayOpenOldSystemImport = mayImport && mayOpenAdminPage(access, "admin/people");
  const [refreshKey, setRefreshKey] = useState(0);
  // Bumped when riders were imported, so a route card that is open reads its riders again.
  const [ridersKey, setRidersKey] = useState(0);
  // first load only: a refresh (alerts, saved stops) must not blank the page and remount the live map
  const { data, error } = useAsync(() => fetchFleet(tenant.id), [tenant.id, refreshKey], { cache: false });
  const refresh = () => setRefreshKey((k) => k + 1);

  const [addVehicleOpen, setAddVehicleOpen] = useState(false);
  const [addRouteOpen, setAddRouteOpen] = useState(false);
  const [importRidersOpen, setImportRidersOpen] = useState(false);
  const [openRouteId, setOpenRouteId] = useState<string | null>(null);
  const [editingRoute, setEditingRoute] = useState<Route | null>(null);
  const [archivingRouteId, setArchivingRouteId] = useState<string | null>(null);
  const [acking, setAcking] = useState<string | null>(null);

  useEffect(() => {
    return subscribeVehicleAlerts(tenant.id, (alert) => {
      toast(`${FLEET_ALERT_LABEL[alert.kind] ?? "Alert"}: ${alert.detail}`);
      refresh();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant.id]);

  async function ack(alertId: string) {
    setAcking(alertId);
    try {
      await acknowledgeAlert(alertId, profile.id, data?.alerts.find((a) => a.id === alertId)?.trip_id);
      refresh();
    } catch (err) {
      toast("Could not acknowledge the alert: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setAcking(null);
    }
  }

  // Archive a route (there is no delete and no restore): the API refuses while learners ride it or a bus is on a trip on it, and says why.
  async function archive(route: Route) {
    if (!(await confirmDialog(archiveRouteConfirm(route.name)))) return;
    setArchivingRouteId(route.id);
    try {
      await archiveRoute({ tenantId: tenant.id, routeId: route.id });
      if (openRouteId === route.id) setOpenRouteId(null);
      toast(`${route.name} archived`);
      refresh();
    } catch (err) {
      toast("Could not archive the route: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setArchivingRouteId(null);
    }
  }

  const assignmentByVehicle = useMemo(() => {
    const m = new Map<string, AssignmentRow>();
    for (const a of data?.assignments ?? []) m.set(a.vehicle_id, a);
    return m;
  }, [data]);
  // The vehicle list carries no position on the new system; each bus's last position is read with the map's buses.
  const lastSeenOf = useMemo(() => new Map((data?.buses ?? []).map((b) => [b.vehicle.id, b.vehicle.last_ping_at])), [data]);


  return (
    <>
      <PageHead
        eyebrow="Fleet"
        title="Buses and drivers"
        blurb="Vehicles, routes and who's driving them, plus every bus currently on the road."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/bus-riders-report`)}>Bus riders</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/transport-prices`)}>Transport prices</Button>
            {mayImport && <Button onClick={() => setImportRidersOpen(true)}>Import bus riders</Button>}
            <Button onClick={() => setAddRouteOpen(true)}>+ Add route</Button>
            <Button variant="accent" onClick={() => setAddVehicleOpen(true)}>+ Add vehicle</Button>
          </>
        }
      />

      <div className="px-7 py-6">
        {error ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load the fleet: {error.message}
          </p>
        ) : !data ? (
          <div className="grid gap-6">
            <TableSkeleton rows={3} />
            <TableSkeleton rows={3} />
            <TableSkeleton rows={3} />
          </div>
        ) : (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-8">
            <StatRow
              stats={[
                { label: "Vehicles", value: String(data.vehicles.length), sub: `${data.vehicles.filter((v) => v.active).length} active` },
                { label: "Routes", value: String(data.routes.length) },
                { label: "Drivers", value: String(data.drivers.length) },
                ...(caps.assignments ? [{ label: "Assigned", value: String(data.assignments.length), sub: `of ${data.vehicles.length} vehicles` }] : []),
                { label: "Open alerts", value: String(data.alerts.length), sub: data.alerts.length > 0 ? "needs a look" : "all clear" },
              ]}
            />

            <section>
              <h2 className="mb-3 text-[14px] font-semibold">Live map</h2>
              <FleetLiveMap tenantId={tenant.id} buses={data.buses} className="h-[560px] rounded-xl border border-line" />
            </section>

            <section>
              <h2 className="mb-1 text-[14px] font-semibold">Children on the buses</h2>
              <p className="mb-3 text-[12.5px] text-ink-muted">Who's on, still to be picked up, and dropped off on every bus on the road, as the drivers mark them. Updates every 15 seconds.</p>
              <LiveBusRiders tenantId={tenant.id} vehicles={data.vehicles} routes={data.routes} drivers={data.drivers} />
            </section>

            {data.alerts.length > 0 && (
              <section>
                <h2 className="mb-3 text-[14px] font-semibold">Alerts</h2>
                <div className="grid gap-2">
                  {data.alerts.map((a) => (
                    <div
                      key={a.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3"
                    >
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold text-warn-ink">
                          <Mono>{a.vehicle?.plate_number ?? "Vehicle"}</Mono> · {FLEET_ALERT_LABEL[a.kind] ?? "Alert"}
                        </div>
                        <div className="mt-0.5 text-[12.5px] text-warn-ink/90">{a.detail}</div>
                        <div className="mt-0.5 text-[11px] text-ink-faint">{fmtAlertTime(a.created_at)}</div>
                      </div>
                      <Button onClick={() => void ack(a.id)} disabled={acking === a.id}>
                        {acking === a.id ? "Acknowledging…" : "Acknowledge"}
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section>
              <h2 className="mb-3 text-[14px] font-semibold">Vehicles</h2>
              <DataTable
                columns={[
                  {
                    key: "plate", header: "Vehicle", width: "1.4fr",
                    render: (v: Vehicle) => <Cell sub={v.make_model ?? undefined}><Mono>{v.plate_number}</Mono></Cell>,
                  },
                  { key: "capacity", header: "Capacity", render: (v: Vehicle) => <span className="text-[13px]">{v.capacity ?? "—"}</span> },
                  { key: "status", header: "Status", render: (v: Vehicle) => <Badge tone={v.active ? "ok" : "muted"}>{v.active ? "Active" : "Inactive"}</Badge> },
                  ...(caps.assignments ? [{
                    key: "assigned", header: "Driver & route", width: "1.6fr",
                    render: (v: Vehicle) => {
                      const a = assignmentByVehicle.get(v.id);
                      if (!a) return <span className="text-[12.5px] text-ink-faint">Unassigned</span>;
                      return (
                        <span className="text-[12.5px]">
                          {a.driver?.full_name ?? "Driver"}
                          {a.route?.name ? <span className="text-ink-faint"> · {a.route.name}</span> : null}
                        </span>
                      );
                    },
                  }] : []),
                  { key: "seen", header: "Last seen", render: (v: Vehicle) => <span className="text-[12px] text-ink-faint">{fmtLastSeen(v.last_ping_at ?? lastSeenOf.get(v.id) ?? null)}</span> },
                ]}
                rows={data.vehicles}
                rowKey={(v) => v.id}
                minWidth="800px"
                empty={{
                  title: "No vehicles yet",
                  body: "Add the school's first bus to start assigning drivers and routes.",
                  action: <Button variant="primary" onClick={() => setAddVehicleOpen(true)}>+ Add vehicle</Button>,
                }}
              />
            </section>

            <section>
              <h2 className="mb-3 text-[14px] font-semibold">Routes</h2>
              {data.routes.length === 0 ? (
                <div className="rounded-lg border border-line bg-white px-6 py-10 text-center">
                  <p className="text-[13px] text-ink-muted">No routes yet. Add one to start listing its stops.</p>
                </div>
              ) : (
                <ol className="grid gap-2">
                  {data.routes.map((r) => (
                    <RouteCard
                      key={`${r.id}-${ridersKey}`}
                      route={r}
                      tenantId={tenant.id}
                      open={openRouteId === r.id}
                      canEditStops={caps.routeStopEditor}
                      canSeeStops={caps.routeStops}
                      onToggle={() => setOpenRouteId(openRouteId === r.id ? null : r.id)}
                      onEdit={() => setEditingRoute(r)}
                      onArchive={() => void archive(r)}
                      archiving={archivingRouteId === r.id}
                      busy={archivingRouteId !== null}
                      toast={toast}
                      onSaved={() => { toast(`Stops saved for ${r.name}`); refresh(); }}
                    />
                  ))}
                </ol>
              )}
            </section>

            <TripHistory tenantId={tenant.id} />

            <section>
              <h2 className="mb-3 text-[14px] font-semibold">Assign a driver</h2>
              {data.vehicles.length === 0 ? (
                <p className="text-[13px] text-ink-muted">Add a vehicle first.</p>
              ) : data.drivers.length === 0 ? (
                <p className="text-[13px] text-ink-muted">
                  {caps.assignments
                    ? 'No driver accounts exist yet. A driver needs an account with the "driver" role before they can be assigned.'
                    : "No drivers to choose from. A driver needs a sign-in with the driver role, and you need the People area to see the school's staff."}
                </p>
              ) : (
                <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
                  {data.vehicles.map((v) => (
                    <AssignRow
                      key={v.id}
                      vehicle={v}
                      drivers={data.drivers}
                      routes={data.routes}
                      current={assignmentByVehicle.get(v.id) ?? null}
                      known={caps.assignments}
                      tenantId={tenant.id}
                      toast={toast}
                      onAssigned={() => { toast(`Assigned a driver to ${v.plate_number}`); refresh(); }}
                    />
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      <AddVehicleModal
        open={addVehicleOpen}
        onClose={() => setAddVehicleOpen(false)}
        tenantId={tenant.id}
        toast={toast}
        onCreated={() => { toast("Vehicle added"); refresh(); }}
      />
      <AddRouteModal
        open={addRouteOpen}
        onClose={() => setAddRouteOpen(false)}
        tenantId={tenant.id}
        toast={toast}
        onCreated={() => { toast("Route added"); refresh(); }}
      />
      <EditRouteModal
        route={editingRoute}
        onClose={() => setEditingRoute(null)}
        tenantId={tenant.id}
        toast={toast}
        onSaved={() => { toast("Route saved"); refresh(); }}
      />
      {importRidersOpen && (
        <ImportLearnerUpdatesModal
          tenantId={tenant.id}
          mode="bus"
          onClose={() => setImportRidersOpen(false)}
          onOpenOldSystemImport={mayOpenOldSystemImport ? () => navigate(`/s/${tenant.slug}/admin/old-system-import`) : undefined}
          onImported={(result) => {
            setImportRidersOpen(false);
            toast(learnerUpdatesResultMessage(result));
            setRidersKey((k) => k + 1);
            refresh();
          }}
        />
      )}
    </>
  );
}

function RouteCard({ route, tenantId, open, canEditStops, canSeeStops, onToggle, onEdit, onArchive, archiving, busy, onSaved, toast }: {
  route: Route; tenantId: string; open: boolean; canEditStops: boolean; canSeeStops: boolean; onToggle: () => void;
  onEdit: () => void; onArchive: () => void; archiving: boolean; busy: boolean; onSaved: () => void; toast: ToastFn;
}) {
  // Bumped on every save, so both panels reload what the other one changed.
  const [version, setVersion] = useState(0);
  const saved = () => { setVersion((v) => v + 1); onSaved(); };
  return (
    <li className="overflow-hidden rounded-xl border" style={{ borderColor: open ? "var(--accent)" : "#E2E6E2" }}>
      <div className="flex items-center gap-3 pr-4">
        <button onClick={onToggle} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-3.5 py-3.5 pl-4 text-left">
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-semibold">{route.name}</span>
            {route.description && <span className="mt-0.5 block text-[12.5px] text-ink-muted">{route.description}</span>}
          </span>
          <span aria-hidden className="text-ink-faint">{open ? "−" : "+"}</span>
        </button>
        <button type="button" onClick={onEdit} disabled={busy} aria-label={`Edit ${route.name}`} className="text-[12px] font-semibold text-ink-muted hover:underline disabled:opacity-50">
          Edit
        </button>
        <button type="button" onClick={onArchive} disabled={busy} aria-label={`Archive ${route.name}`} className="text-[12px] font-semibold text-warn-ink hover:underline disabled:opacity-50">
          {archiving ? "Archiving…" : "Archive"}
        </button>
      </div>

      {open && (
        <div className="border-t border-line-soft bg-page px-4 py-3.5">
          {canEditStops ? (
            <>
              <StopsEditor key={`stops-${version}`} routeId={route.id} tenantId={tenantId} toast={toast} onSaved={saved} />
              <div className="mt-4 border-t border-line-soft pt-3.5">
                <RouteRiderTrips key={`riders-${version}`} routeId={route.id} tenantId={tenantId} toast={toast} />
              </div>
            </>
          ) : canSeeStops ? (
            <StopsList routeId={route.id} />
          ) : (
            <p className="text-[12.5px] text-ink-muted">
              A route's stops and riders cannot be shown or changed here yet: the new system can add a stop but cannot list them.
              While a bus is on a trip, the Children on the buses list above shows each child's stop.
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * A route's stops in order, read only: the new system lists them but cannot change, remove or reorder one yet, so there is no editor.
 * Stop 1 is the school end of the route.
 */
function StopsList({ routeId }: { routeId: string }) {
  const { data: stops, loading, error } = useAsync(() => listRouteStops(routeId), [routeId]);
  if (error) return <p className="text-[12.5px] text-warn-ink">Could not load stops: {error.message}</p>;
  if (loading || !stops) return <Skeleton className="h-20 w-full" />;
  return (
    <div className="grid gap-2">
      {stops.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">No stops with a position yet.</p>
      ) : (
        <ol className="grid gap-1 text-[13px]">
          {stops.map((s) => (
            <li key={s.id} className="flex flex-wrap items-baseline gap-x-2">
              <span className="w-6 shrink-0 text-right font-mono text-[11.5px] text-ink-faint">{s.sequence}</span>
              <span className="font-medium">{s.name}</span>
              <span className="font-mono text-[11.5px] text-ink-faint">{s.lat.toFixed(4)}, {s.lng.toFixed(4)}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="text-[11.5px] text-ink-faint">
        The new system lists a route's stops but cannot change or remove one yet. Stop 1 is the school end of the route.
      </p>
    </div>
  );
}

/**
 * id: the saved stop this row is, so saving keeps its riders on it. band / was: the fare band picked ("" for none) and the one the row
 * was loaded with; the band is only sent when they differ, so a stop the person did not touch keeps its band.
 */
interface StopRow { id?: string; name: string; lat: string; lng: string; band: string; was: string }

/** The fare bands and each stop's band (null where they cannot be read, and then no band picker is drawn). */
async function loadStopBands(tenantId: string, routeId: string) {
  const [bands, stops] = await Promise.all([loadAllFareBands(tenantId), apiListStopsWithBands(routeId, tenantId).catch(() => null)]);
  return bands === null || stops === null ? null : { bands, stopBand: new Map(stops.map((s) => [s.id, s.fare_band_id ?? ""])) };
}

function StopsEditor({ routeId, tenantId, toast, onSaved }: {
  routeId: string; tenantId: string; toast: ToastFn; onSaved: () => void;
}) {
  const { tenant } = useTenantSession();
  const { data: stops, loading, error } = useAsync(() => listRouteStops(routeId), [routeId]);
  // Each stop also has a fare band, which sets what its riders are billed for transport.
  const { data: fare, loading: fareLoading } = useAsync(() => (loadStopBands(tenantId, routeId)), [routeId, tenantId]);
  const [rows, setRows] = useState<StopRow[] | null>(null);
  const [saving, setSaving] = useState(false);
  const money = (cents: number) => formatMoney(cents, tenant.country);

  useEffect(() => {
    if (stops && !fareLoading && rows === null) {
      setRows(stops.map((s) => ({ id: s.id, name: s.name, lat: String(s.lat), lng: String(s.lng), band: fare?.stopBand.get(s.id) ?? "", was: fare?.stopBand.get(s.id) ?? "" })));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stops, fareLoading]);

  function update(i: number, patch: Partial<StopRow>) {
    setRows((r) => (r ?? []).map((row, idx) => (idx === i ? { ...row, ...patch } : row)));
  }
  function addRow() {
    setRows((r) => [...(r ?? []), { name: "", lat: "", lng: "", band: "", was: "" }]);
  }
  function removeRow(i: number) {
    setRows((r) => (r ?? []).filter((_, idx) => idx !== i));
  }

  async function save() {
    const parsed = (rows ?? [])
      .map((r) => ({ id: r.id, name: r.name.trim(), lat: Number(r.lat), lng: Number(r.lng), band: fare ? bandToSend(r) : undefined }))
      .filter((r) => r.name && Number.isFinite(r.lat) && Number.isFinite(r.lng))
      .map(({ band, ...r }) => (band === undefined ? r : { ...r, fare_band_id: band }));
    setSaving(true);
    try {
      await replaceRouteStops(tenantId, routeId, parsed);
      onSaved();
    } catch (err) {
      toast("Could not save stops: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSaving(false);
    }
  }

  if (error) return <p className="text-[12.5px] text-warn-ink">Could not load stops: {error.message}</p>;
  if (loading || rows === null) return <Skeleton className="h-20 w-full" />;

  return (
    <div className="grid gap-2.5">
      {fare && <p className="text-[11.5px] text-ink-faint">A stop's fare band sets what its riders are billed for transport. A stop with no band blocks billing for its riders. Bands are managed under Transport prices.</p>}
      {rows.length === 0 && <p className="text-[12.5px] text-ink-muted">No stops yet. Add one below.</p>}
      {rows.map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <input
            value={row.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="Stop name"
            aria-label={`Stop ${i + 1} name`}
            className="min-w-[140px] flex-1 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
          />
          <input
            value={row.lat} onChange={(e) => update(i, { lat: e.target.value })} placeholder="Lat" type="number" step="any"
            aria-label={`Stop ${i + 1} latitude`}
            className="w-24 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
          />
          <input
            value={row.lng} onChange={(e) => update(i, { lng: e.target.value })} placeholder="Lng" type="number" step="any"
            aria-label={`Stop ${i + 1} longitude`}
            className="w-24 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
          />
          {fare && (
            <select
              value={row.band} onChange={(e) => update(i, { band: e.target.value })}
              aria-label={`Stop ${i + 1} fare band`}
              className="max-w-[260px] rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
            >
              {bandPickerOptions(fare.bands, row.was, money).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          )}
          <button onClick={() => removeRow(i)} aria-label={`Remove stop ${i + 1}`} className="text-[12px] font-semibold text-warn-ink">
            Remove
          </button>
        </div>
      ))}
      <div className="flex items-center gap-2.5">
        <Button onClick={addRow}>+ Add stop</Button>
        <Button variant="primary" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : "Save stops"}</Button>
      </div>
    </div>
  );
}

function AssignRow({ vehicle, drivers, routes, current, known, tenantId, toast, onAssigned }: {
  vehicle: Vehicle; drivers: DriverOption[]; routes: Route[]; current: AssignmentRow | null; known: boolean;
  tenantId: string; toast: ToastFn; onAssigned: () => void;
}) {
  const [driverId, setDriverId] = useState(current?.driver_id ?? "");
  const [routeId, setRouteId] = useState(current?.route_id ?? "");
  const [saving, setSaving] = useState(false);

  async function assign() {
    if (!driverId) return;
    setSaving(true);
    try {
      await assignDriver({ tenantId, vehicleId: vehicle.id, driverId, routeId: routeId || null });
      onAssigned();
    } catch (err) {
      toast("Could not assign driver: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-line-soft bg-white px-3.5 py-2.5">
      <div className="min-w-[150px]">
        <div className="text-[13px] font-medium"><Mono>{vehicle.plate_number}</Mono></div>
        <div className="mt-0.5 text-[11.5px] text-ink-faint">
          {!known ? "Choosing a driver replaces the one now on this bus" : current ? `Currently ${current.driver?.full_name ?? "assigned"}${current.route?.name ? ` · ${current.route.name}` : ""}` : "Unassigned"}
        </div>
      </div>
      <select
        value={driverId} onChange={(e) => setDriverId(e.target.value)} aria-label={`Driver for ${vehicle.plate_number}`}
        className="max-w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
      >
        <option value="">Choose a driver</option>
        {drivers.map((d) => <option key={d.id} value={d.id}>{d.full_name}</option>)}
      </select>
      <select
        value={routeId} onChange={(e) => setRouteId(e.target.value)} aria-label={`Route for ${vehicle.plate_number}`}
        className="max-w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
      >
        <option value="">No route yet</option>
        {routes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </select>
      <Button variant="primary" onClick={() => void assign()} disabled={saving || !driverId}>
        {saving ? "Assigning…" : current && known ? "Reassign" : "Assign"}
      </Button>
    </div>
  );
}

function AddVehicleModal({ open, onClose, tenantId, toast, onCreated }: {
  open: boolean; onClose: () => void; tenantId: string; toast: ToastFn; onCreated: () => void;
}) {
  const [plate, setPlate] = useState("");
  const [makeModel, setMakeModel] = useState("");
  const [capacity, setCapacity] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) { setPlate(""); setMakeModel(""); setCapacity(""); }
  }, [open]);

  async function submit() {
    if (!plate.trim()) return;
    setSaving(true);
    try {
      await createVehicle({
        tenantId,
        plateNumber: plate.trim(),
        makeModel: makeModel.trim() || undefined,
        capacity: capacity.trim() ? Number(capacity) : undefined,
      });
      onCreated();
      onClose();
    } catch (err) {
      toast("Could not add vehicle: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow="Fleet"
      title="Add a vehicle"
      blurb="The plate number is how drivers and parents will recognise it."
      actions={
        <Button variant="primary" onClick={() => void submit()} disabled={saving || !plate.trim()}>
          {saving ? "Adding…" : "Add vehicle"}
        </Button>
      }
    >
      <div className="grid gap-3.5">
        <TextField id="vehiclePlate" label="Plate number" placeholder="e.g. KDA 214B" value={plate} onChange={(e) => setPlate(e.target.value)} />
        <TextField id="vehicleMakeModel" label="Make and model" hint="Optional." placeholder="e.g. Toyota Hiace" value={makeModel} onChange={(e) => setMakeModel(e.target.value)} />
        <TextField id="vehicleCapacity" label="Capacity" hint="Optional." type="number" placeholder="e.g. 33" value={capacity} onChange={(e) => setCapacity(e.target.value)} />
      </div>
    </Modal>
  );
}

function AddRouteModal({ open, onClose, tenantId, toast, onCreated }: {
  open: boolean; onClose: () => void; tenantId: string; toast: ToastFn; onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) { setName(""); setDescription(""); }
  }, [open]);

  async function submit() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      await createRoute({ tenantId, name: name.trim(), description: description.trim() || undefined });
      onCreated();
      onClose();
    } catch (err) {
      toast("Could not add route: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow="Fleet"
      title="Add a route"
      blurb={fleetCapabilities().routeStopEditor ? "Add stops once the route exists." : fleetCapabilities().routeStops ? "A route's stops are listed on its card. The new system cannot add or change them here yet." : "The new system cannot show or change a route's stops yet."}
      actions={
        <Button variant="primary" onClick={() => void submit()} disabled={saving || !name.trim()}>
          {saving ? "Adding…" : "Add route"}
        </Button>
      }
    >
      <div className="grid gap-3.5">
        <TextField id="routeName" label="Route name" placeholder="e.g. Route B - Thika Road" value={name} onChange={(e) => setName(e.target.value)} />
        <TextArea id="routeDescription" label="Description" hint="Optional." value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
    </Modal>
  );
}

/** Rename a route or change its description. Only what changed is sent; a name another route has (an archived one's too) is refused. */
function EditRouteModal({ route, onClose, tenantId, toast, onSaved }: {
  route: Route | null; onClose: () => void; tenantId: string; toast: ToastFn; onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (route) { setName(route.name); setDescription(route.description ?? ""); }
  }, [route]);

  const edits = route ? routeEdits(route, name, description) : null;

  async function submit() {
    if (!route || !edits) return;
    setSaving(true);
    try {
      await updateRoute({ tenantId, routeId: route.id, ...edits });
      onSaved();
      onClose();
    } catch (err) {
      toast("Could not save the route: " + (err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={route !== null}
      onClose={onClose}
      eyebrow="Fleet"
      title="Edit route"
      blurb="Riders, stops and buses stay on the route. A new name shows everywhere the route is named."
      actions={
        <Button variant="primary" onClick={() => void submit()} disabled={saving || !edits}>
          {saving ? "Saving…" : "Save route"}
        </Button>
      }
    >
      <div className="grid gap-3.5">
        <TextField id="editRouteName" label="Route name" value={name} onChange={(e) => setName(e.target.value)} />
        <TextArea id="editRouteDescription" label="Description" hint="Optional. Leave it empty to remove it." value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
    </Modal>
  );
}
