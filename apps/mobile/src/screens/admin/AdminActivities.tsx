import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import {
  ACTIVITY_CATEGORY_LABEL,
  EVENT_KIND_LABEL,
  EVENT_STATUS_LABEL,
  addActivityMembers,
  createActivity,
  fetchActiveLearners,
  fetchActivities,
  fetchActivityEvents,
  fetchActivityMembers,
  fetchMemberCounts,
  removeActivityMember,
  updateActivity,
  validateActivity,
  type ActivityCategory,
  type ActivityEventRow,
  type ActivityRow,
  type LearnerOption,
  type MemberRow,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { StaffSession } from "../../lib/staffSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { SearchableSelect } from "../../ui/SearchableSelect";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, shortDateTime } from "../console/consoleBadges";

type ActivityTab = "clubs" | "events";

/**
 * School admin sports & activities overview (FIG-1904 M4, FIG-1911): lists clubs, societies and
 * sports teams with member counts, patrons, create/edit club details, and member add/remove.
 */
export function AdminActivities({ session }: { session: Pick<StaffSession, "accent" | "tenantId"> }) {
  const { s, t, accentInk } = useTheme();
  const a = accentFor(session.accent);
  const [tab, setTab] = useState<ActivityTab>("clubs");
  const [activities, setActivities] = useState<ActivityRow[]>([]);
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const [events, setEvents] = useState<ActivityEventRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<ActivityRow | null>(null);
  const [members, setMembers] = useState<MemberRow[] | null>(null);
  const [membersLoading, setMembersLoading] = useState(false);
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);

  const [learners, setLearners] = useState<LearnerOption[]>([]);
  const [pickedLearnerId, setPickedLearnerId] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ActivityRow | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<ActivityCategory>("club");
  const [meetingSchedule, setMeetingSchedule] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, memberCounts, eventList] = await Promise.all([
        fetchActivities(session.tenantId),
        fetchMemberCounts(session.tenantId),
        fetchActivityEvents(session.tenantId),
      ]);
      setActivities(list);
      setCounts(memberCounts);
      setEvents(eventList);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load activities.");
    } finally {
      setLoading(false);
    }
  }, [session.tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openActivity(row: ActivityRow) {
    setSelected(row);
    setMembers(null);
    setMemberError(null);
    setPickedLearnerId(null);
    setMembersLoading(true);
    try {
      const [memberList, learnerList] = await Promise.all([
        fetchActivityMembers(row.id),
        learners.length ? Promise.resolve(learners) : fetchActiveLearners(session.tenantId).catch(() => []),
      ]);
      setMembers(memberList);
      if (learnerList.length) setLearners(learnerList);
    } catch {
      setMembers([]);
    } finally {
      setMembersLoading(false);
    }
  }

  function openCreate() {
    setEditing(null);
    setName("");
    setCategory("club");
    setMeetingSchedule("");
    setDescription("");
    setFormError(null);
    setFormOpen(true);
  }

  function openEdit(act: ActivityRow) {
    setSelected(null);
    setEditing(act);
    setName(act.name);
    setCategory(act.category);
    setMeetingSchedule(act.meetingSchedule ?? "");
    setDescription(act.description ?? "");
    setFormError(null);
    setFormOpen(true);
  }

  async function submitForm() {
    const checked = validateActivity({ name, category, description, meetingSchedule });
    if (!checked.ok) {
      setFormError(checked.message);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) await updateActivity(editing.id, checked.value);
      else await createActivity(session.tenantId, checked.value);
      setFormOpen(false);
      await load();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Could not save activity.");
    } finally {
      setSaving(false);
    }
  }

  async function addSelectedMember() {
    if (!selected || !pickedLearnerId) return;
    setMemberBusyId("add-member");
    setMemberError(null);
    try {
      await addActivityMembers(session.tenantId, selected.id, [pickedLearnerId]);
      setPickedLearnerId(null);
      const updated = await fetchActivityMembers(selected.id);
      setMembers(updated);
      await load();
    } catch (err: unknown) {
      setMemberError(err instanceof Error ? err.message : "Could not add member.");
    } finally {
      setMemberBusyId(null);
    }
  }

  async function removeMember(studentId: string) {
    if (!selected) return;
    setMemberBusyId(studentId);
    setMemberError(null);
    try {
      await removeActivityMember(selected.id, studentId);
      const updated = await fetchActivityMembers(selected.id);
      setMembers(updated);
      await load();
    } catch (err: unknown) {
      setMemberError(err instanceof Error ? err.message : "Could not remove member.");
    } finally {
      setMemberBusyId(null);
    }
  }

  const activityRows: CardRow[] = activities.map((act) => {
    const count = counts.get(act.id) ?? 0;
    const patronNames = act.patrons.map((p) => p.name).join(", ");
    return {
      key: act.id,
      title: act.name,
      subtitle: `${ACTIVITY_CATEGORY_LABEL[act.category]} · ${count} member${count === 1 ? "" : "s"}`,
      meta: [
        ...(act.meetingSchedule ? [act.meetingSchedule] : []),
        ...(patronNames ? [`Patrons: ${patronNames}`] : []),
      ],
      trailing: <StatusPill label={act.active ? "Active" : "Closed"} tone={act.active ? "ok" : "muted"} />,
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

  const currentMemberIds = new Set((members ?? []).map((m) => m.studentId));
  const learnerOptions = learners
    .filter((l) => !currentMemberIds.has(l.id))
    .map((l) => ({ value: l.id, label: l.name, hint: l.className || undefined }));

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

        {tab === "clubs" && <Button label="+ Add club" tint={a.deep} onPress={openCreate} />}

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
        dismissable={!memberBusyId}
        onClose={() => setSelected(null)}
        footer={
          <View style={{ flexDirection: "row", gap: 8 }}>
            {selected && (
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Edit details" disabled={!!memberBusyId} onPress={() => openEdit(selected)} />
              </View>
            )}
            <View style={{ flex: 1 }}>
              <Button variant="secondary" label="Close" disabled={!!memberBusyId} onPress={() => setSelected(null)} />
            </View>
          </View>
        }
      >
        {selected && (
          <View style={{ gap: 10 }}>
            <Text style={s.small}>{ACTIVITY_CATEGORY_LABEL[selected.category]}</Text>
            {!!selected.description && <Text style={s.body}>{selected.description}</Text>}
            {!!selected.meetingSchedule && <Text style={s.small}>Meets: {selected.meetingSchedule}</Text>}
            {!!memberError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{memberError}</Text>}

            <Text accessibilityRole="header" style={[s.h2, { marginTop: 4 }]}>Members</Text>
            {learnerOptions.length > 0 && (
              <View style={{ gap: 8 }}>
                <SearchableSelect
                  label="Add learner"
                  options={learnerOptions}
                  value={pickedLearnerId}
                  onChange={setPickedLearnerId}
                  tint={a.deep}
                  placeholder="Pick a learner"
                />
                {pickedLearnerId && (
                  <Button
                    label="Add member"
                    tint={a.deep}
                    loading={memberBusyId === "add-member"}
                    onPress={() => void addSelectedMember()}
                  />
                )}
              </View>
            )}

            {membersLoading ? (
              <ActivityIndicator color={accentInk(a.deep)} />
            ) : members && members.length === 0 ? (
              <Text style={s.small}>No members yet.</Text>
            ) : (
              members?.map((m) => (
                <View key={m.studentId} style={[s.card, { padding: 12, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }]}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ fontSize: 14, fontWeight: "600", color: t.appSurface.ink }}>{m.name}</Text>
                    <Text style={s.faint}>{[m.className, m.role].filter(Boolean).join(" · ") || "Member"}</Text>
                  </View>
                  <Button
                    variant="quiet"
                    label="Remove"
                    disabled={!!memberBusyId}
                    loading={memberBusyId === m.studentId}
                    onPress={() => void removeMember(m.studentId)}
                  />
                </View>
              ))
            )}
          </View>
        )}
      </Sheet>

      <Sheet
        visible={formOpen}
        title={editing ? `Edit ${editing.name}` : "Add club or sport"}
        dismissable={!saving}
        onClose={() => setFormOpen(false)}
        footer={
          <View style={{ gap: 8 }}>
            {!!formError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{formError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Cancel" disabled={saving} onPress={() => setFormOpen(false)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Save club" tint={a.deep} loading={saving} onPress={() => void submitForm()} />
              </View>
            </View>
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <Field label="Activity name" value={name} onChangeText={setName} placeholder="e.g. Science Club" />
          <SegmentedControl
            label="Category"
            tint={a.deep}
            value={category}
            onChange={(v) => setCategory(v)}
            options={[
              { value: "club" as const, label: "Club" },
              { value: "sport" as const, label: "Sport" },
              { value: "arts" as const, label: "Arts" },
              { value: "other" as const, label: "Other" },
            ]}
          />
          <Field label="Meeting schedule (optional)" value={meetingSchedule} onChangeText={setMeetingSchedule} placeholder="e.g. Wed 4:00 PM" />
          <Field label="Description (optional)" value={description} onChangeText={setDescription} placeholder="What the group does" multiline />
        </View>
      </Sheet>
    </View>
  );
}
