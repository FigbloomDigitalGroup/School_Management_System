import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  declarePlatformIncident,
  fetchPlatformIncidents,
  resolvePlatformIncident,
  type IncidentSeverity,
  type PlatformIncident,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { EmptyState, ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, shortDateTime } from "../console/consoleBadges";

type FilterState = "all" | "open" | "resolved";

/** Platform incidents log with declare and resolve flows (FIG-1904 M4). */
export function PlatformIncidents({ session }: { session: PlatformSession }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);
  const [incidents, setIncidents] = useState<PlatformIncident[]>([]);
  const [filter, setFilter] = useState<FilterState>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [severity, setSeverity] = useState<IncidentSeverity>("SEV-2");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [affected, setAffected] = useState("1");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setIncidents(await fetchPlatformIncidents());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load incidents.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleDeclare() {
    const cleanTitle = title.trim();
    const cleanSummary = summary.trim();
    const count = Math.max(0, Number.parseInt(affected.trim() || "0", 10) || 0);
    if (!cleanTitle) { setFormError("Title is required."); return; }
    if (!cleanSummary) { setFormError("Summary is required."); return; }
    setSaving(true);
    setFormError(null);
    try {
      await declarePlatformIncident({ severity, title: cleanTitle, summary: cleanSummary, affected_schools: count });
      setTitle("");
      setSummary("");
      setAffected("1");
      setSeverity("SEV-2");
      setSheetOpen(false);
      await load();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Could not declare incident.");
    } finally {
      setSaving(false);
    }
  }

  async function handleResolve(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await resolvePlatformIncident(id);
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not resolve incident.");
    } finally {
      setBusyId(null);
    }
  }

  const visible = incidents.filter((inc) => {
    if (filter === "open") return inc.status !== "resolved";
    if (filter === "resolved") return inc.status === "resolved";
    return true;
  });

  return (
    <View style={s.screen}>
      <ScreenHeader
        title="Incidents"
        sub={`${incidents.filter((i) => i.status !== "resolved").length} open`}
        color={a.deep}
        back
      />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Button label="Declare incident" tint={a.deep} onPress={() => { setFormError(null); setSheetOpen(true); }} />
        <SegmentedControl
          label="Incident state"
          tint={a.deep}
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All" },
            { value: "open", label: "Open" },
            { value: "resolved", label: "Resolved" },
          ]}
        />

        {error ? (
          <ErrorState title="Couldn't load incidents" body={error} onRetry={() => void load()} />
        ) : !loading && visible.length === 0 ? (
          <EmptyState title="No incidents in this view" body="Platform incidents appear here when declared." />
        ) : (
          visible.map((inc) => (
            <View key={inc.id} style={[s.card, { padding: 14, gap: 6 }]}>
              <View style={[s.row, { justifyContent: "space-between", alignItems: "flex-start" }]}>
                <Text style={{ flex: 1, fontSize: 15, fontWeight: "600", color: t.appSurface.ink }}>{inc.title}</Text>
                <StatusPill label={inc.severity} />
              </View>
              <Text style={s.small}>{inc.summary}</Text>
              <View style={[s.row, { justifyContent: "space-between", alignItems: "center" }]}>
                <Text style={s.faint}>
                  {inc.affected_schools} school{inc.affected_schools === 1 ? "" : "s"} · {shortDateTime(inc.opened_at)}
                </Text>
                <StatusPill label={inc.status} />
              </View>
              {inc.status !== "resolved" && (
                <View style={{ marginTop: 4 }}>
                  <Button
                    variant="secondary"
                    label="Mark resolved"
                    loading={busyId === inc.id}
                    onPress={() => void handleResolve(inc.id)}
                  />
                </View>
              )}
            </View>
          ))
        )}
      </ScrollView>

      <Sheet
        visible={sheetOpen}
        title="Declare incident"
        dismissable={!saving}
        onClose={() => setSheetOpen(false)}
        footer={
          <View style={{ gap: 8 }}>
            {!!formError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{formError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Cancel" disabled={saving} onPress={() => setSheetOpen(false)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Declare" tint={a.deep} loading={saving} onPress={() => void handleDeclare()} />
              </View>
            </View>
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <SegmentedControl
            label="Severity"
            tint={a.deep}
            value={severity}
            onChange={setSeverity}
            options={[
              { value: "SEV-1", label: "SEV-1" },
              { value: "SEV-2", label: "SEV-2" },
              { value: "SEV-3", label: "SEV-3" },
            ]}
          />
          <Field label="Title" value={title} onChangeText={setTitle} placeholder="Short incident headline" />
          <Field label="Summary" value={summary} onChangeText={setSummary} multiline placeholder="What is affected and current impact" />
          <Field label="Affected schools" value={affected} onChangeText={setAffected} keyboardType="number-pad" />
        </View>
      </Sheet>
    </View>
  );
}
