import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { apiListRouteRidersDetail, apiListStopsWithBands, listRoutes } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ridersFromDetail } from "../../components/fleet/RiderTripsView";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { ALL_ROUTES, busRidersSpec, classNameMap, compareRoutes, ridersText, ridersWithoutStop, splitRoutes, type BusRouteRiders } from "./BusRidersReportView";
import { usePeopleRosterQuery } from "./PeopleReportData";
import { useReportsBack } from "../../components/report/reportsBack";

const busKey = (tenantId: string, ...parts: string[]) => [tenantId, "bus-riders-report", ...parts].join(":");

/**
 * Bus riders (admin/bus-riders-report, API build; opened from Fleet and from All reports): who rides each route and where they get on, in stop
 * order, one route to a printed page, with Print and CSV from the same list. It reads what the Fleet screen reads (the routes, each route's riders
 * and stops) and, only to name each learner's class, the roster the People screen reads: a reader who may not read the roster still gets the
 * report, without the Class column. The logic is in BusRidersReportView.ts; the API decides who may read and says so when it refuses.
 */
export function BusRidersReport() {
  const back = useReportsBack();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const [pick, setPick] = useState(ALL_ROUTES);

  const routesQ = useQuery(busKey(tenant.id, "routes"), () => listRoutes(tenant.id), { staleTime: 30_000 });
  const activeRoutes = useMemo(() => (routesQ.data ?? []).filter((r) => r.active !== false), [routesQ.data]);
  // every route's riders and stops, read together; a change made on Fleet shows on the next visit
  const ridersQ = useQuery(
    routesQ.data ? busKey(tenant.id, "riders", activeRoutes.map((r) => r.id).join(",")) : null,
    async (): Promise<BusRouteRiders[]> =>
      Promise.all(
        activeRoutes.map(async (r) => {
          const [detail, stops] = await Promise.all([apiListRouteRidersDetail(r.id, tenant.id), apiListStopsWithBands(r.id, tenant.id)]);
          return { route: { id: r.id, name: r.name }, stops: stops.map((s) => ({ id: s.id, name: s.name, sequence: s.sequence })), riders: ridersFromDetail(detail.riders) };
        }),
      ),
    { staleTime: 0 },
  );
  const rosterQ = usePeopleRosterQuery(tenant.id);

  const routes = useMemo(() => ridersQ.data ?? [], [ridersQ.data]);
  // the roster only names classes: when it cannot be read (or has not been yet) there is no Class column
  const classOf = useMemo(() => (rosterQ.data ? classNameMap(rosterQ.data.classes, rosterQ.data.students) : null), [rosterQ.data]);
  const spec = useMemo(() => (ridersQ.data && !rosterQ.loading ? busRidersSpec({ routes, classOf, pick }) : null), [ridersQ.data, rosterQ.loading, routes, classOf, pick]);
  const { withoutRiders } = useMemo(() => splitRoutes(routes), [routes]);
  const noStop = ridersWithoutStop(routes, pick);
  const pickLabel = pick === ALL_ROUTES ? "all routes" : routes.find((r) => r.route.id === pick)?.route.name ?? "";

  const error = routesQ.error ?? ridersQ.error;
  const loading = routesQ.loading || (routesQ.data !== null && ridersQ.loading) || rosterQ.loading;
  const sortedRoutes = useMemo(() => [...routes].sort((a, b) => compareRoutes(a.route, b.route)), [routes]);

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Transport"
        title="Bus riders"
        blurb="Who rides each route and where they get on, in stop order. Print one route, or every route with each on its own page."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fleet`)}>Fleet</Button>
            <ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, "bus riders", pickLabel]} csvGroupLabel="Route" breakBetweenGroups numbered />
          </>
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the bus riders" error={error} onRetry={() => { routesQ.retry(); ridersQ.retry(); }} />}
        {!error && loading && <TableSkeleton rows={8} />}

        {!error && !loading && routesQ.data && activeRoutes.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no bus routes yet. Add them under <Link to={`/s/${tenant.slug}/admin/fleet`} className="font-semibold text-forest hover:underline">Fleet</Link>, then put learners on them from Students & staff (Manage learner, Home and bus).
          </p>
        )}

        {!error && !loading && spec && activeRoutes.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
              <label className="flex min-w-0 max-w-full items-center gap-2">
                <span className="font-semibold">Route</span>
                <select value={pick} onChange={(e) => setPick(e.target.value)} className="min-w-0 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]">
                  <option value={ALL_ROUTES}>All routes (one per page)</option>
                  {sortedRoutes.map((r) => <option key={r.route.id} value={r.route.id}>{r.route.name} ({ridersText(r.riders.length)})</option>)}
                </select>
              </label>
              {spec.subtitle && <span className="text-ink-muted">{spec.subtitle}</span>}
            </div>

            {noStop > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                {noStop === 1 ? "1 rider has" : `${noStop.toLocaleString()} riders have`} no stop yet, so they are listed last and cannot be billed transport. Set a stop under{" "}
                <Link to={`/s/${tenant.slug}/admin/fleet`} className="font-semibold underline">Fleet</Link> (open the route, then Riders).
              </p>
            )}

            {classOf === null && (
              <p role="note" className="text-[12px] leading-relaxed text-ink-muted">Classes could not be read with your access, so there is no Class column.</p>
            )}

            <ReportTable
              spec={spec}
              rowKey={(_r, gi, ri) => `${gi}-${ri}`}
              minWidth="560px"
              empty={
                pick === ALL_ROUTES
                  ? { title: "No one rides a bus yet", body: "Put learners on a route from Students & staff (Manage learner, Home and bus) and they will be listed here." }
                  : { title: "No one rides this route yet", body: "Put learners on it from Students & staff (Manage learner, Home and bus), or pick another route." }
              }
            />

            {pick === ALL_ROUTES && withoutRiders.length > 0 && (
              <p className="text-[12px] leading-relaxed text-ink-muted">
                No riders yet on: {withoutRiders.map((r) => r.route.name).join(", ")}.
              </p>
            )}
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
            <p className="text-[12px] text-ink-muted">
              What each rider is billed is on the <Link to={`/s/${tenant.slug}/admin/transport-report`} className="font-semibold text-forest hover:underline">Transport report</Link>.
            </p>
          </>
        )}
      </div>
    </>
  );
}
