import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { Check } from "lucide-react-native";
import { CONTROL_FONT_SCALE, fontSize, HIT } from "../theme";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  /** Just this option is off (dimmed, and a screen reader says so). */
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  /** Names the group for a screen reader ("Attendance status"). It is not drawn; put a visible label above the control if one is needed. */
  label: string;
  /** Two to four options. More than that does not fit a phone's width: use SearchableSelect. */
  options: readonly SegmentOption<T>[];
  /** The chosen option, or null for none yet. */
  value: T | null;
  onChange: (value: T) => void;
  /** The school's accent. The chosen segment's edge, check and label are drawn from it (made readable in dark). Ink by default. */
  tint?: string;
  /** The whole control is off. */
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * One choice out of two to four short options, side by side: Present / Absent, Day / Week. It is a radio group, so a
 * screen reader says which is chosen. The chosen segment is marked four ways: a check mark, a heavier label, a lifted
 * card and a stronger edge, so colour is never the only cue. Every segment is at least 44dp tall.
 */
export function SegmentedControl<T extends string>({ label, options, value, onChange, tint, disabled = false, style }: SegmentedControlProps<T>) {
  const { t, accentInk } = useTheme();
  const styles = useStyles();
  const mark = tint ? accentInk(tint) : t.appSurface.ink;

  if (__DEV__ && (options.length < 2 || options.length > 4)) {
    console.warn(`SegmentedControl "${label}" has ${options.length} options; it is made for two to four.`);
  }

  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={[styles.track, disabled && styles.off, style]}>
      {options.map((option) => {
        const on = option.value === value;
        const off = disabled || !!option.disabled;
        return (
          <Tap
            key={option.value}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: on, disabled: off }}
            disabled={off}
            onPress={() => { if (!on) onChange(option.value); }}
            pressedScale={1}
            style={[styles.segment, on ? [styles.chosen, { borderColor: mark }] : null, !!option.disabled && !disabled && styles.off]}
          >
            {on && <Check size={16} color={mark} />}
            <Text
              maxFontSizeMultiplier={CONTROL_FONT_SCALE}
              style={{ flexShrink: 1, textAlign: "center", fontSize: fontSize.small, fontWeight: on ? "700" : "500", color: on ? mark : t.appSurface.inkMuted }}
            >
              {option.label}
            </Text>
          </Tap>
        );
      })}
    </View>
  );
}

const useStyles = themedStyles(({ t }) => ({
  // The outer edge is the 3:1 field line, so the control reads as a control on a plain page.
  track: { flexDirection: "row", gap: 4, padding: 4, borderRadius: t.radius.lg + 4, backgroundColor: t.appSurface.shell, borderWidth: 1, borderColor: t.appSurface.field },
  // Every segment has the same 2px edge, transparent when not chosen, so choosing one moves nothing.
  segment: { ...HIT, flex: 1, flexDirection: "row", gap: 6, alignItems: "center", justifyContent: "center", paddingHorizontal: 8, paddingVertical: 8, borderRadius: t.radius.lg, borderWidth: 2, borderColor: "transparent" },
  chosen: { backgroundColor: t.appSurface.card },
  off: { opacity: 0.5 },
}));
