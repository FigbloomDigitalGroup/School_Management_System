import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import {
  ACTIVITY_CATEGORY_LABEL,
  EVENT_KIND_LABEL,
  EVENT_STATUS_LABEL,
  fetchActivities,
  fetchActivityEvents,
  fetchActivityMembers,
  fetchMemberCounts,
  fetchMyPatronActivityIds,
  type ActivityEventRow,
  type ActivityRow,
  type MemberRow,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { TeacherSession } from "../../teacherNavigation";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, shortDateTime } from "../console/consoleBadges";

type Tab = "clubs" | "events";

/**
 * Teacher clubs, teams & activities overview: highlights clubs this teacher
 * sponsors as patron, inspects member rosters, and lists scheduled events.
 */
export function TeacherActivities({ session }: { session: TeacherSession }) {
  const { s, t, accentInk } = useTheme();
  const a = accentFor(session.accent);
  const [tab, setTab] = useState<Tab>("clubs");
  const [activities, setActivities] = useState<ActivityRow[]>([]);
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const [patronIds, setPatronIds] = useState<Set<string>>(new Set());
  const [events, setEvents] = useState<ActivityEventRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<ActivityRow | null>(null);
  const [members, setMembers] = useState<MemberRow[] | null>(null);
  const [membersLoading, setMembersLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, memberCounts, myPatrons, eventList] = await Promise.all([
        fetchActivities(session.tenantId),
        fetchMemberCounts(session.tenantId),
        fetchMyPatronActivityIds(session.profileId).catch(() => new Set<string>()),
        fetchActivityEvents(session.tenantId),
      ]);
      setActivities(list);
      setCounts(memberCounts);
      setPatronIds(myPatrons);
      setEvents(eventList);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load activities.");
    } finally {
      setLoading(false);
    }
  }, [session.tenantId, session.profileId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openActivity(row: ActivityRow) {
    setSelected(row);
    setMembers(null);
    setMembersLoading(true);
    try {
      setMembers(await fetchActivityMembers(row.id));
    } catch {
      setMembers([]);
    } finally {
      setMembersLoading(false);
    }
  }

  const activityRows: CardRow[] = activities.map((act) => {
    const count = counts.get(act.id) ?? 0;
    const isPatron = patronIds.has(act.id);
    return {
      key: act.id,
      title: act.name,
      subtitle: `${ACTIVITY_CATEGORY_LABEL[act.category]} · ${count} member${count === 1 ? "" : "s"}`,
      meta: [
        ...(isPatron ? ["You are a patron"] : []),
        ...(act.meetingSchedule ? [act.meetingSchedule] : []),
      ],
      trailing: <StatusPill label={isPatron ? "Patron" : act.active ? "Active" : "Closed"} tone={isPatron ? "info" : act.active ? "ok" : "muted"} />,
      onPress: () => void openActivity(act),
    };
  });

  const eventRows: CardRow[] = events.map((ev) => ({
    key: ev.id,
    title: ev.title,
    subtitle: `${EVENT_KIND_LABEL[ev.kind]}${ev.venue ? ` · ${ev.venue}` : ""}`,
    meta: [shortDateTime(ev.startsAt)],
    trailing: <StatusPill label={EVENT_STATUS_LABEL[ev.status]} />,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader
        title="Sports & activities"
        sub={`${activities.length} activit${activities.length === 1 ? "y" : "ies"}`}
        color={a.deep}
        back
      />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <SegmentedControl
          label="View"
          tint={a.deep}
          value={tab}
          onChange={setTab}
          options={[
            { value: "clubs", label: `Clubs & sports (${activities.length})` },
            { value: "events", label: `Events (${events.length})` },
          ]}
        />

        {error ? (
          <ErrorState title="Couldn't load activities" body={error} onRetry={() => void load()} />
        ) : tab === "events" ? (
          <CardList
            rows={eventRows}
            loading={loading}
            emptyTitle="No events scheduled"
            emptyBody="Fixtures, trips and performances appear here."
          />
        ) : (
          <CardList
            rows={activityRows}
            loading={loading}
            emptyTitle="No clubs or sports yet"
            emptyBody="School activities and teams appear here once added."
          />
        )}
      </ScrollView>

      <Sheet
        visible={!!selected}
        title={selected?.name ?? "Activity"}
        onClose={() => setSelected(null)}
        footer={<Button variant="secondary" label="Close" onPress={() => setSelected(null)} />}
      >
        {selected && (
          <View style={{ gap: 10 }}>
            <Text style={s.small}>{ACTIVITY_CATEGORY_LABEL[selected.category]}</Text>
            {!!selected.description && <Text style={s.body}>{selected.description}</Text>}
            {!!selected.meetingSchedule && <Text style={s.small}>Meets: {selected.meetingSchedule}</Text>}

            <Text accessibilityRole="header" style={[s.h2, { marginTop: 4 }]}>Members</Text>
            {membersLoading ? (
              <ActivityIndicator color={accentInk(a.deep)} />
            ) : members && members.length === 0 ? (
              <Text style={s.small}>No members yet.</Text>
            ) : (
              members?.map((m) => (
                <View key={m.studentId} style={[s.card, { padding: 12, gap: 2 }]}>
                  <Text style={{ fontSize: 14, fontWeight: "600", color: t.appSurface.ink }}>{m.name}</Text>
                  <Text style={s.faint}>{[m.className, m.role].filter(Boolean).join(" · ") || "Member"}</Text>
                </View>
              ))
            )}
          </View>
        )}
      </Sheet>
    </View>
  );
}
