import { useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import {
  BEHAVIOUR_KIND_LABEL,
  INCIDENT_ACTION_LABEL,
  fetchFamilyBehaviour,
  type BehaviourEntryRow,
  type BehaviourSettings,
  type LearnerPoints,
} from "@figbloom/shared";
import { StatusPill, type BadgeTone } from "../screens/console/consoleBadges";
import { EmptyState, ErrorState } from "../ui/StateView";
import { useTheme } from "../ui/ThemeContext";

function entryTone(e: BehaviourEntryRow): BadgeTone {
  if (e.kind === "merit") return "ok";
  if (e.kind === "incident" || e.severity === "serious") return "warn";
  return "info";
}

function signedPoints(e: BehaviourEntryRow): string {
  if (!e.points) return "";
  return e.kind === "merit" ? `+${e.points}` : `-${e.points}`;
}

/**
 * Shared behaviour and conduct view for a guardian viewing their child or a
 * learner viewing their own record. Only shows entries the school lets families see.
 */
export function FamilyBehaviourView({
  studentId,
  tenantId,
  tint,
  emptySubject,
}: {
  studentId: string;
  tenantId: string;
  tint: string;
  emptySubject: string;
}) {
  const { t, s, accentInk } = useTheme();
  const [data, setData] = useState<{
    settings: BehaviourSettings;
    entries: BehaviourEntryRow[];
    points: LearnerPoints | undefined;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    fetchFamilyBehaviour(studentId, tenantId)
      .then((res) => { if (alive) setData(res); })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Could not load behaviour records.");
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [studentId, tenantId, reloadKey]);

  if (loading) return <ActivityIndicator color={accentInk(tint)} style={{ marginTop: 28 }} />;
  if (error || !data) {
    return (
      <ErrorState
        title="Couldn't load behaviour"
        body={error ?? "Please try again."}
        onRetry={() => setReloadKey((k) => k + 1)}
      />
    );
  }

  const { settings, entries, points } = data;
  const visibleEntries = entries.filter((e) => {
    if (e.kind === "demerit" && !settings.parents_see_demerits) return false;
    if (e.kind === "incident" && !settings.parents_see_incidents) return false;
    return true;
  });

  return (
    <View style={{ gap: 14 }}>
      {settings.points_enabled && points && (
        <View style={[s.card, { gap: 8 }]}>
          <Text style={s.eyebrow}>CONDUCT POINTS</Text>
          <View style={{ flexDirection: "row", gap: 12 }}>
            {points.balance !== null && (
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 22, fontWeight: "700", color: accentInk(tint) }}>{points.balance}</Text>
                <Text style={s.faint}>Balance</Text>
              </View>
            )}
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 22, fontWeight: "700", color: t.status.okInk }}>+{points.merit_points}</Text>
              <Text style={s.faint}>Merits</Text>
            </View>
            {settings.parents_see_demerits && (
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 22, fontWeight: "700", color: t.status.warnInk }}>-{points.demerit_points}</Text>
                <Text style={s.faint}>Demerits</Text>
              </View>
            )}
          </View>
        </View>
      )}

      {visibleEntries.length === 0 ? (
        <EmptyState title="No behaviour records" body={`Entries shared with ${emptySubject} show here.`} />
      ) : (
        visibleEntries.map((e) => {
          const pts = signedPoints(e);
          return (
            <View key={e.id} style={[s.card, { gap: 6 }]}>
              <View style={[s.row, { justifyContent: "space-between", alignItems: "flex-start", gap: 8 }]}>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: t.appSurface.ink, fontSize: 14.5, fontWeight: "600" }}>
                    {e.categoryName || BEHAVIOUR_KIND_LABEL[e.kind]}
                    {pts ? ` · ${pts} pts` : ""}
                  </Text>
                  <Text style={s.faint}>{e.occurred_on}</Text>
                </View>
                <StatusPill label={BEHAVIOUR_KIND_LABEL[e.kind]} tone={entryTone(e)} />
              </View>
              {!!e.note && <Text style={s.small}>{e.note}</Text>}
              {!!e.action_taken && (
                <Text style={s.faint}>Action: {INCIDENT_ACTION_LABEL[e.action_taken] ?? e.action_taken}</Text>
              )}
            </View>
          );
        })
      )}
    </View>
  );
}
