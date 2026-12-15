import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import {
  cancelLeaveRequest, fetchMyLeaveRequests, formatShortDate, leaveMode, requestLeave,
  type LeaveRequest, type LeaveStatus,
} from "@figbloom/shared";
import { accentFor, perScheme } from "../../theme";
import { HrLeave } from "../../components/HrLeave";
import { ScreenHeader } from "../../components/ScreenHeader";
import { useHrLeaveAccess } from "../../lib/useHrLeaveAccess";
import type { TeacherSession } from "../../teacherNavigation";
import { Button } from "../../ui/Button";
import { DateTimeField } from "../../ui/DateTimeField";
import { Field } from "../../ui/Field";
import { splitDateTime } from "../../lib/dateInput";
import { EmptyState, ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";

const STATUS_LABEL: Record<LeaveStatus, string> = {
  pending: "Awaiting review", approved: "Approved", rejected: "Rejected", cancelled: "Cancelled",
};
const STATUS_STYLE = perScheme((t): Record<LeaveStatus, { bg: string; ink: string }> => ({
  pending: { bg: t.brand.orangeSoft, ink: t.brand.orangeInk },
  approved: { bg: t.status.okBg, ink: t.status.okInk },
  rejected: { bg: t.appSurface.lineSoft, ink: t.appSurface.inkMuted },
  cancelled: { bg: t.appSurface.lineSoft, ink: t.appSurface.inkMuted },
}));

/**
 * The leave screen: through Figbloom HR at a school whose leave runs there (hr_leave_access()), where the school's own
 * form is not shown; the school's own form, exactly as before, everywhere else. Nothing shows until HR has answered,
 * so neither form flashes up first.
 */
export function TeacherLeave({ session }: { session: TeacherSession }) {
  const { s, accentInk } = useTheme();
  const a = accentFor(session.accent);
  const mode = leaveMode(useHrLeaveAccess(session.profileId));
  if (mode === "schools") return <SchoolsLeave session={session} />;
  return (
    <View style={s.screen}>
      <ScreenHeader title="Leave" sub={mode === "hr" ? "Through Figbloom HR" : "Request time off"} color={a.deep} back />
      {mode === "hr" ? <HrLeave accent={session.accent} /> : <ActivityIndicator style={{ marginTop: 24 }} color={accentInk(a.deep)} />}
    </View>
  );
}

/** Request time off and see the school's decision, picking dates natively via DateTimeField. */
function SchoolsLeave({ session }: { session: TeacherSession }) {
  const { t, s, accentInk, scheme } = useTheme();
  const a = accentFor(session.accent);
  const [requests, setRequests] = useState<LeaveRequest[] | null>(null);
  /** The list failed to load: not the same as "nothing requested", and it can be retried. */
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [startsOn, setStartsOn] = useState<string | null>(null);
  const [endsOn, setEndsOn] = useState<string | null>(null);
  const [dateError, setDateError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setFailed(false);
    fetchMyLeaveRequests(session.profileId)
      .then((r) => { if (alive) setRequests(r); })
      .catch(() => { if (alive) { setRequests([]); setFailed(true); } });
    return () => { alive = false; };
  }, [session.profileId, reloadKey]);

  async function submit() {
    const startsDate = startsOn ? splitDateTime(startsOn).date : "";
    const endsDate = endsOn ? splitDateTime(endsOn).date : "";
    if (!startsDate || !endsDate) { setStatus("Pick a start and end date."); return; }
    if (endsDate < startsDate) { setDateError("The end date is before the start date."); return; }
    setSaving(true);
    setStatus(null);
    try {
      await requestLeave({ tenantId: session.tenantId, teacherId: session.profileId, startsOn: startsDate, endsOn: endsDate, reason });
      setStartsOn(null);
      setEndsOn(null);
      setReason("");
      setReloadKey((k) => k + 1);
      setStatus("Leave requested — the principal will review it.");
    } catch (err) {
      setStatus(err instanceof Error ? `Could not request leave: ${err.message}` : "Could not request leave.");
    } finally {
      setSaving(false);
    }
  }

  async function withdraw(id: string) {
    try {
      await cancelLeaveRequest(id);
      setReloadKey((k) => k + 1);
    } catch {
      setStatus("Could not withdraw — check your connection and try again.");
    }
  }

  return (
    <View style={s.screen}>
      <ScreenHeader title="Leave" sub="Request time off" color={a.deep} back />

      <ScrollView contentContainerStyle={{ padding: 16 }} keyboardShouldPersistTaps="handled">
        <View style={[s.card, { gap: 10 }]}>
          <View style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
            <DateTimeField
              label="From"
              mode="date"
              value={startsOn}
              onChange={(v) => { setStartsOn(v); setDateError(null); }}
              style={{ flex: 1 }}
            />
            <DateTimeField
              label="To"
              mode="date"
              value={endsOn}
              min={startsOn}
              onChange={(v) => { setEndsOn(v); setDateError(null); }}
              error={dateError ?? undefined}
              style={{ flex: 1 }}
            />
          </View>

          <Field
            label="Reason (optional)"
            value={reason}
            onChangeText={setReason}
            placeholder="e.g. Family event out of town"
            multiline
          />

          <Button label="Request leave" loading={saving} disabled={!startsOn || !endsOn} onPress={() => void submit()} />
          {!!status && <Text accessibilityLiveRegion="polite" style={s.small}>{status}</Text>}
        </View>

        <Text style={[s.eyebrow, { marginTop: 20, marginBottom: 8 }]}>YOUR REQUESTS</Text>
        {requests === null ? (
          <ActivityIndicator color={accentInk(a.deep)} />
        ) : failed ? (
          <ErrorState title="Couldn't load your requests" onRetry={() => { setRequests(null); setReloadKey((k) => k + 1); }} />
        ) : requests.length === 0 ? (
          <EmptyState title="Nothing requested yet" body="Leave you ask for, and the school's decision on it, shows here." />
        ) : (
          requests.map((r) => {
            const style = STATUS_STYLE[scheme][r.status];
            return (
              <View key={r.id} style={[s.card, { marginBottom: 8, padding: 12 }]}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: t.appSurface.ink, fontSize: 13.5, fontWeight: "600" }}>
                      {formatShortDate(r.starts_on)} – {formatShortDate(r.ends_on)}
                    </Text>
                    {!!r.reason && <Text style={[s.faint, { marginTop: 2 }]}>{r.reason}</Text>}
                    {!!r.review_note && <Text style={[s.faint, { marginTop: 2, fontStyle: "italic" }]}>"{r.review_note}"</Text>}
                  </View>
                  <View style={[s.pill, { backgroundColor: style.bg }]}>
                    <Text style={[s.pillLabel, { color: style.ink }]}>{STATUS_LABEL[r.status]}</Text>
                  </View>
                </View>
                {r.status === "pending" && (
                  <Button variant="quiet" label="Withdraw" tint={t.status.warnInk} onPress={() => void withdraw(r.id)} style={{ alignSelf: "flex-start", marginTop: 4 }} />
                )}
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}
