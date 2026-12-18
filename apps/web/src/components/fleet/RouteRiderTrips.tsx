import { useState } from "react";
import { apiListRouteRidersDetail, apiListStopsWithBands, apiSetRiderTrip, userMessage, type RiderTrip } from "@figbloom/shared";
import { Skeleton } from "../ui/Skeleton";
import type { ToastFn } from "../ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { Avatar } from "../Avatar";
import { loadAllFareBands } from "./fareBandLoad";
import { TRIP_OPTIONS, riderChange, riderWarning, ridersFromDetail, stopChoices, type RiderRow } from "./RiderTripsView";

const SELECT = "rounded-md border border-[#D3DAD5] bg-white px-2 py-1 text-[12.5px]";

/**
 * Who rides a route, on the API build: each rider's stop and whether they take the bus both ways or one way. The stop and the trip decide what
 * a transport fee bills the rider (the price of the stop's fare band for the trip), so a rider with no stop, or at a stop with no band, is
 * marked here. (The Supabase build keeps the older RouteRiders list, with "Rebuild stops from riders' homes", which the API cannot do yet.)
 * A change is saved at once with the API's assignment call; the office needs the Transport right to make it.
 */
export function RouteRiderTrips({ routeId, tenantId, toast }: { routeId: string; tenantId: string; toast: ToastFn }) {
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const { data, loading, error } = useAsync(
    async () => {
      const [detail, stops, bands] = await Promise.all([apiListRouteRidersDetail(routeId, tenantId), apiListStopsWithBands(routeId, tenantId), loadAllFareBands(tenantId)]);
      return { riders: ridersFromDetail(detail.riders), stops, bands };
    },
    [routeId, tenantId, reload],
    { cache: false },
  );

  async function save(row: RiderRow, change: { stopId?: string | null; trip?: RiderTrip }) {
    const next = riderChange(row, change);
    setSaving(row.learnerId);
    try {
      await apiSetRiderTrip({ learnerId: next.learnerId, routeId, stopId: next.stopId, trip: next.trip }, tenantId);
      toast(`${row.name} saved.`);
      setReload((k) => k + 1);
    } catch (err) {
      toast(`Could not save ${row.name}: ${userMessage(err)}`, "error");
    } finally {
      setSaving(null);
    }
  }

  if (error) return <p className="text-[12.5px] text-warn-ink">Could not load riders: {error.message}</p>;
  if (loading && !data) return <Skeleton className="h-16 w-full" />;
  if (!data) return null;
  const { riders, stops, bands } = data;
  const choices = stopChoices(stops, bands);

  return (
    <div className="grid gap-2.5">
      <h4 className="text-[13px] font-semibold">Riders ({riders.length})</h4>
      {riders.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">No one rides this route yet. Put learners on it from People (Manage learner, Home and bus).</p>
      ) : (
        <ul className="grid gap-1.5">
          {riders.map((r) => {
            const warning = riderWarning(r, stops, bands);
            return (
              <li key={r.learnerId} className="grid gap-1 rounded-md bg-white px-2.5 py-2 text-[12.5px]">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="flex min-w-[160px] flex-1 items-center gap-2">
                    <Avatar id={r.learnerId} name={r.name} url={null} size={24} />
                    <span className="min-w-0 truncate font-medium">{r.name}</span>
                    {r.admissionNo && <span className="shrink-0 font-mono text-[11.5px] text-ink-faint">{r.admissionNo}</span>}
                  </span>
                  <select
                    aria-label={`Stop for ${r.name}`}
                    value={r.stopId ?? ""}
                    disabled={saving === r.learnerId}
                    onChange={(e) => void save(r, { stopId: e.target.value === "" ? null : e.target.value })}
                    className={`${SELECT} max-w-[240px]`}
                  >
                    {choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                  <select
                    aria-label={`Trip for ${r.name}`}
                    value={r.trip}
                    disabled={saving === r.learnerId}
                    onChange={(e) => void save(r, { trip: e.target.value as RiderTrip })}
                    className={SELECT}
                  >
                    {TRIP_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                {warning && <p className="text-[11.5px] text-warn-ink">{warning}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
