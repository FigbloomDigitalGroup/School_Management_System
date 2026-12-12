import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import {
  VISIT_STATUS_LABEL,
  VISIT_STEP_LABEL,
  escalateVisit,
  fetchVisitHosts,
  findVisitLearners,
  nextVisitSteps,
  recordVisit,
  setVisitStatus,
  visitDraftProblem,
  visitHostLabel,
  visitQueue,
  visitorsCapabilities,
  type Visit,
  type VisitDraft,
  type VisitHost,
  type VisitHostKind,
  type VisitLearner,
  type VisitStatus,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { StaffSession } from "../../lib/staffSession";
import { useDayVisits } from "../../lib/useDayVisits";
import { accentFor, perScheme } from "../../theme";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { SearchableSelect } from "../../ui/SearchableSelect";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { EmptyState, ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";

const TONE = perScheme((t) => ({
  expected: { bg: t.brand.orangeSoft, ink: t.brand.orangeInk },
  at_reception: { bg: t.status.infoBg, ink: t.status.infoInk },
  with_host: { bg: t.status.okBg, ink: t.status.okInk },
  left: { bg: t.status.mutedBg, ink: t.status.mutedInk },
} satisfies Record<VisitStatus, { bg: string; ink: string }>));

function clock(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Staff gate & reception visitor log (FIG-1904 M4): lists today's visits live, records arriving
 * visitors from a bottom sheet, moves active visits through their next steps, and escalates
 * arrivals to the principal's office when enabled.
 */
export function StaffVisitors({ session }: { session: Pick<StaffSession, "accent" | "tenantId"> }) {
  const { t, s, accentInk } = useTheme();
  const a = accentFor(session.accent);
  const { visits, error, reload } = useDayVisits(session.tenantId);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [visitorName, setVisitorName] = useState("");
  const [visitorPhone, setVisitorPhone] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [vehiclePlate, setVehiclePlate] = useState("");
  const [purpose, setPurpose] = useState("");
  const [hostKind, setHostKind] = useState<VisitHostKind>("office");
  const [entryPoint, setEntryPoint] = useState<Visit["entry_point"]>("gate");
  const [hosts, setHosts] = useState<VisitHost[]>([]);
  const [hostId, setHostId] = useState<string | null>(null);
  const [learnerQuery, setLearnerQuery] = useState("");
  const [learners, setLearners] = useState<VisitLearner[]>([]);
  const [studentId, setStudentId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const canEscalate = visitorsCapabilities().escalateAfterArrival;

  useEffect(() => {
    if (!sheetOpen || hostKind !== "teacher" || hosts.length > 0) return;
    let alive = true;
    fetchVisitHosts(session.tenantId)
      .then((rows) => { if (alive) setHosts(rows); })
      .catch(() => {});
    return () => { alive = false; };
  }, [sheetOpen, hostKind, hosts.length, session.tenantId]);

  useEffect(() => {
    if (!sheetOpen || hostKind !== "learner") return;
    const trimmed = learnerQuery.trim();
    if (trimmed.length < 2) { setLearners([]); return; }
    let alive = true;
    findVisitLearners(session.tenantId, trimmed)
      .then((rows) => { if (alive) setLearners(rows); })
      .catch(() => {});
    return () => { alive = false; };
  }, [sheetOpen, hostKind, learnerQuery, session.tenantId]);

  function resetForm() {
    setVisitorName("");
    setVisitorPhone("");
    setIdNumber("");
    setVehiclePlate("");
    setPurpose("");
    setHostKind("office");
    setEntryPoint("gate");
    setHostId(null);
    setStudentId(null);
    setLearnerQuery("");
    setLearners([]);
    setFormError(null);
  }

  async function submitVisit() {
    const draft: VisitDraft = {
      visitor_name: visitorName.trim(),
      visitor_phone: visitorPhone.trim() || undefined,
      id_number: idNumber.trim() || undefined,
      vehicle_plate: vehiclePlate.trim() || undefined,
      purpose: purpose.trim(),
      host_kind: hostKind,
      host_id: hostKind === "teacher" ? hostId : null,
      student_id: hostKind === "learner" ? studentId : null,
    };
    const problem = visitDraftProblem(draft);
    if (problem) { setFormError(problem); return; }

    setSaving(true);
    setFormError(null);
    try {
      await recordVisit(session.tenantId, draft, entryPoint);
      resetForm();
      setSheetOpen(false);
      reload();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Could not record visitor.");
    } finally {
      setSaving(false);
    }
  }

  async function advance(visit: Visit, next: VisitStatus) {
    setBusyId(visit.id);
    setActionError(null);
    try {
      await setVisitStatus(visit.id, next);
      reload();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Could not update visitor status.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleEscalate(visit: Visit) {
    setBusyId(visit.id);
    setActionError(null);
    try {
      await escalateVisit(visit.id);
      reload();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Could not escalate visitor.");
    } finally {
      setBusyId(null);
    }
  }

  const here = visits ? visitQueue(visits) : [];
  const gone = visits ? visits.filter((v) => v.status === "left") : [];
  const sub = !visits
    ? "Today's gate & reception log"
    : here.length > 0
      ? `${here.length} here now · ${visits.length} today`
      : `${visits.length} visit${visits.length === 1 ? "" : "s"} today`;

  return (
    <View style={s.screen}>
      <ScreenHeader title="Visitors" sub={sub} color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Button label="Record visitor" tint={a.deep} onPress={() => { resetForm(); setSheetOpen(true); }} />

        {!!actionError && (
          <View style={s.banner} accessibilityRole="alert">
            <Text style={s.bannerText}>{actionError}</Text>
          </View>
        )}

        {error ? (
          <ErrorState title="Couldn't load visitors" body={error} onRetry={reload} />
        ) : !visits ? (
          <View style={{ paddingVertical: 32, alignItems: "center" }}>
            <ActivityIndicator size="large" color={accentInk(a.deep)} />
          </View>
        ) : visits.length === 0 ? (
          <EmptyState title="No visitors logged today" body="Visitors signed in at the gate or reception appear here." />
        ) : (
          <>
            {here.length > 0 && <Text style={s.eyebrow}>HERE NOW · {here.length}</Text>}
            {here.map((v) => (
              <StaffVisitCard
                key={v.id}
                visit={v}
                tint={a.deep}
                busy={busyId === v.id}
                canEscalate={canEscalate}
                onStep={(next) => void advance(v, next)}
                onEscalate={() => void handleEscalate(v)}
              />
            ))}
            {gone.length > 0 && (
              <Text style={[s.eyebrow, { marginTop: here.length > 0 ? 8 : 0 }]}>
                EARLIER TODAY · {gone.length}
              </Text>
            )}
            {gone.map((v) => (
              <StaffVisitCard
                key={v.id}
                visit={v}
                tint={a.deep}
                busy={busyId === v.id}
                canEscalate={false}
                onStep={(next) => void advance(v, next)}
                onEscalate={() => {}}
              />
            ))}
          </>
        )}
      </ScrollView>

      <Sheet
        visible={sheetOpen}
        title="Record visitor"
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
                <Button label="Check in" tint={a.deep} loading={saving} onPress={() => void submitVisit()} />
              </View>
            </View>
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <Field label="Visitor name" value={visitorName} onChangeText={setVisitorName} placeholder="Full name" />
          <Field label="Purpose" value={purpose} onChangeText={setPurpose} placeholder="Parent meeting, delivery..." />
          <SegmentedControl
            label="Visiting"
            tint={a.deep}
            value={hostKind}
            onChange={(next) => { setHostKind(next); setHostId(null); setStudentId(null); }}
            options={[
              { value: "office", label: "Office" },
              { value: "principal", label: "Principal" },
              { value: "teacher", label: "Staff" },
              { value: "learner", label: "Learner" },
            ]}
          />
          {hostKind === "teacher" && (
            <SearchableSelect
              label="Member of staff"
              placeholder="Pick staff member"
              tint={a.deep}
              value={hostId}
              onChange={setHostId}
              options={hosts.map((h) => ({ value: h.id, label: h.staff_title ? `${h.full_name} (${h.staff_title})` : h.full_name }))}
            />
          )}
          {hostKind === "learner" && (
            <View style={{ gap: 8 }}>
              <Field label="Find learner" value={learnerQuery} onChangeText={setLearnerQuery} placeholder="Type at least 2 letters" />
              {learners.length > 0 && (
                <SearchableSelect
                  label="Learner"
                  placeholder="Pick learner"
                  tint={a.deep}
                  value={studentId}
                  onChange={setStudentId}
                  options={learners.map((l) => ({
                    value: l.id,
                    label: l.class_name ? `${l.full_name} (${l.class_name})` : l.full_name,
                  }))}
                />
              )}
            </View>
          )}
          <SegmentedControl
            label="Entry point"
            tint={a.deep}
            value={entryPoint}
            onChange={setEntryPoint}
            options={[
              { value: "gate", label: "Gate" },
              { value: "reception", label: "Reception" },
            ]}
          />
          <Field label="Phone (optional)" value={visitorPhone} onChangeText={setVisitorPhone} keyboardType="phone-pad" placeholder="07xx..." />
          <Field label="ID number (optional)" value={idNumber} onChangeText={setIdNumber} placeholder="National ID / passport" />
          <Field label="Vehicle plate (optional)" value={vehiclePlate} onChangeText={setVehiclePlate} autoCapitalize="characters" placeholder="KAA 123A" />
        </View>
      </Sheet>
    </View>
  );
}

function StaffVisitCard({
  visit: v,
  tint,
  busy,
  canEscalate,
  onStep,
  onEscalate,
}: {
  visit: Visit;
  tint: string;
  busy: boolean;
  canEscalate: boolean;
  onStep: (next: VisitStatus) => void;
  onEscalate: () => void;
}) {
  const { t, s, scheme } = useTheme();
  const tone = TONE[scheme][v.status];
  const steps = nextVisitSteps(v.status);

  return (
    <View style={[s.card, { padding: 14, gap: 6, opacity: v.status === "left" ? 0.72 : 1 }]}>
      <View style={[s.row, { justifyContent: "space-between", alignItems: "flex-start", gap: 8 }]}>
        <Text style={{ flex: 1, fontSize: 15, fontWeight: "600", color: t.appSurface.ink }}>{v.visitor_name}</Text>
        <View style={{ alignItems: "flex-end", gap: 4 }}>
          <View style={[s.pill, { backgroundColor: tone.bg }]}>
            <Text style={[s.pillLabel, { color: tone.ink }]}>{VISIT_STATUS_LABEL[v.status]}</Text>
          </View>
          {v.escalated && (
            <View style={[s.pill, { backgroundColor: t.status.warnBg }]}>
              <Text style={[s.pillLabel, { color: t.status.warnInk }]}>Principal's office</Text>
            </View>
          )}
        </View>
      </View>
      <Text style={[s.small, { color: t.appSurface.ink }]}>Here to see {visitHostLabel(v)} · {v.entry_point}</Text>
      {!!v.purpose && <Text style={s.small}>{v.purpose}</Text>}
      <Text style={[s.mono, { color: t.appSurface.inkFaint }]}>In {clock(v.arrived_at)} · out {clock(v.left_at)}</Text>
      {(steps.length > 0 || (canEscalate && !v.escalated && v.status !== "left")) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
          {steps.map((step) => (
            <Button
              key={step}
              variant={step === "left" ? "secondary" : "primary"}
              tint={step === "left" ? undefined : tint}
              label={VISIT_STEP_LABEL[step]}
              loading={busy}
              onPress={() => onStep(step)}
            />
          ))}
          {canEscalate && !v.escalated && v.status !== "left" && (
            <Button variant="quiet" tint={t.status.warnInk} label="Escalate" disabled={busy} onPress={onEscalate} />
          )}
        </View>
      )}
    </View>
  );
}
