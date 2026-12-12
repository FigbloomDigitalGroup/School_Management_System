import { ScrollView, Text, View } from "react-native";
import { perScheme, radius } from "../../theme";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Tap } from "../../ui/Tap";
import { useTheme } from "../../ui/ThemeContext";

export type BadgeTone = "ok" | "warn" | "info" | "muted";

const TONE_MAP = perScheme((t) => ({
  ok: { bg: t.status.okBg, ink: t.status.okInk },
  warn: { bg: t.status.warnBg, ink: t.status.warnInk },
  info: { bg: t.status.infoBg, ink: t.status.infoInk },
  muted: { bg: t.status.mutedBg, ink: t.status.mutedInk },
} satisfies Record<BadgeTone, { bg: string; ink: string }>));

/** Classifies tenant, organization, incident or invoice status strings into semantic badge tones. */
export function statusTone(status: string): BadgeTone {
  switch (status) {
    case "active":
    case "approved":
    case "paid":
    case "resolved":
    case "ok":
      return "ok";
    case "overdue":
    case "suspended":
    case "rejected":
    case "setup_stalled":
    case "expired":
    case "down":
    case "SEV-1":
    case "SEV-2":
      return "warn";
    case "trial":
    case "onboarding":
    case "pending":
    case "pending_review":
    case "investigating":
    case "fix_in_review":
    case "degraded":
    case "due":
    case "SEV-3":
      return "info";
    default:
      return "muted";
  }
}

/** Compact pill badge readable in both light and dark modes. */
export function StatusPill({ label, tone }: { label: string; tone?: BadgeTone }) {
  const { s, scheme } = useTheme();
  const palette = TONE_MAP[scheme][tone ?? statusTone(label)];
  return (
    <View style={[s.pill, { backgroundColor: palette.bg }]}>
      <Text style={[s.pillLabel, { color: palette.ink }]}>{label}</Text>
    </View>
  );
}

/** Readable local date/time formatting without failing on invalid timestamps. */
export function shortDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Formats KES cents as an integer KES string ("KES 12,000"). */
export function kesFromCents(cents: number): string {
  const whole = Math.round(cents / 100);
  return `KES ${whole.toLocaleString()}`;
}

/** Compact stat tile for dashboards and usage totals. */
export function StatTile({ label, value }: { label: string; value: string | number }) {
  const { t, s } = useTheme();
  return (
    <View style={[s.card, { flex: 1, minWidth: 130, padding: 12, gap: 4 }]}>
      <Text style={[s.mono, { fontSize: 18, fontWeight: "700", color: t.appSurface.ink }]}>{String(value)}</Text>
      <Text style={s.small}>{label}</Text>
    </View>
  );
}

/** Organization selector shown when an org admin oversees multiple organizations. */
export function OrgSwitcherBar({
  organizations,
  selectedId,
  onSelect,
  tint,
}: {
  organizations: readonly { id: string; name: string }[];
  selectedId: string;
  onSelect: (id: string) => void;
  tint: string;
}) {
  const { t, accentInk } = useTheme();
  if (organizations.length <= 1) return null;
  if (organizations.length <= 4) {
    return (
      <SegmentedControl
        label="Organization"
        tint={tint}
        value={selectedId}
        onChange={onSelect}
        options={organizations.map((o) => ({ value: o.id, label: o.name }))}
      />
    );
  }
  const activeBorder = accentInk(tint);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
      {organizations.map((o) => {
        const chosen = o.id === selectedId;
        return (
          <Tap
            key={o.id}
            accessibilityRole="button"
            accessibilityState={{ selected: chosen }}
            onPress={() => onSelect(o.id)}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: radius.lg,
              borderWidth: chosen ? 2 : 1,
              borderColor: chosen ? activeBorder : t.appSurface.line,
              backgroundColor: t.appSurface.card,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: chosen ? "700" : "500", color: chosen ? activeBorder : t.appSurface.ink }}>
              {o.name}
            </Text>
          </Tap>
        );
      })}
    </ScrollView>
  );
}
