import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  apiFetchPlatformOpsStatus,
  checkServices,
  fetchServiceHistory,
  onApi,
  type PlatformOpsStatus,
  type ServiceCheckResult,
  type ServiceStatusRow,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatTile, StatusPill, shortDateTime } from "../console/consoleBadges";

function formatAge(sec: number | null): string {
  if (sec === null) return "Never";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.round(min / 60)}h ago`;
}

/** Platform system health & worker/queue status (FIG-1904 M4). */
export function PlatformHealth({ session }: { session: PlatformSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const apiMode = onApi();
  const [ops, setOps] = useState<PlatformOpsStatus | null>(null);
  const [history, setHistory] = useState<ServiceStatusRow[]>([]);
  const [liveChecks, setLiveChecks] = useState<ServiceCheckResult[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (apiMode) {
        setOps(await apiFetchPlatformOpsStatus());
      } else {
        setHistory(await fetchServiceHistory());
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load system health.");
    } finally {
      setLoading(false);
    }
  }, [apiMode]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runLiveChecks() {
    setChecking(true);
    setError(null);
    try {
      const results = await checkServices();
      setLiveChecks(results);
      setHistory(await fetchServiceHistory());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not run live checks.");
    } finally {
      setChecking(false);
    }
  }

  const workerRows: CardRow[] = ops
    ? ops.workers.map((w) => ({
        key: w.worker,
        title: w.worker,
        subtitle: w.lastCycleOutcome ?? "No sweep recorded",
        meta: [`Seen ${formatAge(w.lastSeenAgeSeconds)}`, `Sweep ${formatAge(w.lastSweepAgeSeconds)}`],
        trailing: <StatusPill label={w.lastSeenAgeSeconds !== null && w.lastSeenAgeSeconds < 300 ? "ok" : "degraded"} />,
      }))
    : [];

  const legacyRows: CardRow[] = (liveChecks
    ? liveChecks.map((r, i) => ({
        key: `${r.service}-${i}`,
        title: r.service,
        subtitle: r.detail ?? (r.latency_ms !== null ? `${r.latency_ms} ms` : "Checked now"),
        trailing: <StatusPill label={r.status} />,
      }))
    : history.map((h) => ({
        key: h.id,
        title: h.service,
        subtitle: h.detail ?? (h.latency_ms !== null ? `${h.latency_ms} ms` : undefined),
        meta: [shortDateTime(h.checked_at)],
        trailing: <StatusPill label={h.status} />,
      })));

  return (
    <View style={s.screen}>
      <ScreenHeader
        title="System health"
        sub={ops?.generatedAt ? `Updated ${shortDateTime(ops.generatedAt)}` : "Workers, queue and service checks"}
        color={a.deep}
        back
      />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Button
          label={apiMode ? "Refresh health" : "Run live checks"}
          tint={a.deep}
          loading={loading || checking}
          onPress={() => void (apiMode ? load() : runLiveChecks())}
        />

        {error ? (
          <ErrorState title="Couldn't load system health" body={error} onRetry={() => void load()} />
        ) : apiMode ? (
          <>
            {ops && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                <StatTile label="Queued due" value={ops.queue.queuedDue} />
                <StatTile label="Retrying" value={ops.queue.retrying} />
                <StatTile label="Dead jobs" value={ops.queue.dead} />
                <StatTile label="Open recon cases" value={ops.reconciliation.openCases} />
                <StatTile label="Unmatched callbacks" value={ops.unmatchedCallbacks} />
                {ops.unmatchedCases && <StatTile label="Unmatched cases" value={ops.unmatchedCases.open} />}
              </View>
            )}
            <Text accessibilityRole="header" style={s.h2}>Workers</Text>
            <CardList
              rows={workerRows}
              loading={loading}
              emptyTitle="No worker heartbeats"
              emptyBody="Background workers appear here once they report in."
            />
          </>
        ) : (
          <CardList
            rows={legacyRows}
            loading={loading}
            emptyTitle="No service checks recorded"
            emptyBody="Run live checks to test connected services."
          />
        )}
      </ScrollView>
    </View>
  );
}
