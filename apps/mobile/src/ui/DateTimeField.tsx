import { useRef, useState } from "react";
import { Platform, Text, View, type StyleProp, type ViewStyle } from "react-native";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { Calendar, CircleAlert, Clock, X } from "lucide-react-native";
import { fontSize, HIT } from "../theme";
import { Button } from "./Button";
import { clampMoment, formatMoment, momentFromPicks, momentToDate, startingPoint, type DateTimeMode } from "./dateTimeValue";
import { Sheet } from "./Sheet";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";

export type { DateTimeMode } from "./dateTimeValue";

export interface DateTimeFieldProps {
  /** Above the field, like Field's label, and the name a screen reader gives the field. */
  label: string;
  /** `date` picks a day, `time` a time of day, `datetime` a day and then a time. Defaults to `date`. */
  mode?: DateTimeMode;
  /**
   * An ISO instant (what `toISOString()` gives), or null for none. It is shown and picked on this phone's clock. A `date`
   * value is the start of the picked day; a `time` value is the picked time on the day of the previous value (today, if none).
   */
  value: string | null;
  /** Called with the new ISO value, or with null when the person clears it (see `clearable`). Not called when a dialog is dismissed. */
  onChange: (value: string | null) => void;
  /** The earliest allowed moment (ISO). The calendar greys out earlier days, and a time picked before it is moved up to it. By day in `date` mode. */
  min?: string | null;
  /** The latest allowed moment (ISO), the same way. */
  max?: string | null;
  /** Shown while there is no value. Defaults to a plain invitation for the mode. */
  placeholder?: string;
  /** Adds a clear control inside the field while there is a value. Without it a value, once set, can only be changed. */
  clearable?: boolean;
  /** Quiet help under the field. An `error` replaces it. */
  hint?: string;
  error?: string;
  disabled?: boolean;
  /** The wrapper around label, field and message: for spacing. */
  style?: StyleProp<ViewStyle>;
}

const PLACEHOLDER: Record<DateTimeMode, string> = { date: "Choose a date", time: "Choose a time", datetime: "Choose a date and time" };

/**
 * A field that shows a date, a time or both as readable text ("Mon 9 Nov 2026, 08:30") and opens the phone's own picker
 * when tapped: on Android the system dialogs (the date one, then, for `datetime`, the time one), on iOS a sheet with the
 * system picker. Looks and reports errors like Field: label above, a 3:1 edge, an icon with the error message. The whole
 * field is one target, 48dp tall; the clear control, when there is one, is a second 44dp target beside it, not inside it.
 * Dismissing a dialog changes nothing. The value is an ISO string or null; the parent owns it.
 */
export function DateTimeField({ label, mode = "date", value, onChange, min, max, placeholder, clearable = false, hint, error, disabled = false, style }: DateTimeFieldProps) {
  const { t, s, fieldLine, scheme } = useTheme();
  const styles = useStyles();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [draft, setDraft] = useState<Date>(() => new Date());
  // A second tap while an Android dialog is still up would stack another one on top.
  const busy = useRef(false);
  const text = formatMoment(value, mode);
  const Icon = mode === "time" ? Clock : Calendar;
  const minDate = momentToDate(min) ?? undefined;
  const maxDate = momentToDate(max) ?? undefined;

  function commit(date: Date | null, time: Date | null) {
    const picked = momentFromPicks(mode, value, date, time);
    if (picked) onChange(clampMoment(picked, mode, min, max));
  }

  /** One native dialog, as a promise: the picked Date, or null if it was dismissed. */
  function ask(kind: "date" | "time", from: Date): Promise<Date | null> {
    return new Promise((resolve) => {
      DateTimePickerAndroid.open({
        value: from,
        mode: kind,
        is24Hour: true,
        // The time dialog has no range of its own; the pick is clamped afterwards.
        minimumDate: kind === "date" ? minDate : undefined,
        maximumDate: kind === "date" ? maxDate : undefined,
        onChange: (event, picked) => resolve(event.type === "set" && picked ? picked : null),
        onError: () => resolve(null),
      });
    });
  }

  async function open() {
    const from = startingPoint(value, mode, min, max);
    if (Platform.OS !== "android") {
      setDraft(from);
      setSheetOpen(true);
      return;
    }
    if (busy.current) return;
    busy.current = true;
    try {
      const date = mode === "time" ? null : await ask("date", from);
      if (mode !== "time" && !date) return;
      const time = mode === "date" ? null : await ask("time", from);
      if (mode !== "date" && !time) return;
      commit(date, time);
    } finally {
      busy.current = false;
    }
  }

  return (
    <View style={style}>
      <Text style={styles.label}>{label}</Text>
      <View style={[styles.box, { borderColor: error ? t.status.warnInk : fieldLine, borderWidth: error ? 2 : 1 }, disabled && styles.off]}>
        <Tap
          accessibilityLabel={`${label}, ${text || PLACEHOLDER[mode]}`}
          accessibilityHint={`Opens the ${mode === "time" ? "time" : "date"} picker`}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={open}
          pressedScale={1}
          style={styles.open}
        >
          <Text numberOfLines={1} style={[styles.value, { color: text ? t.appSurface.ink : t.appSurface.inkFaint }]}>{text || placeholder || PLACEHOLDER[mode]}</Text>
          <Icon size={20} color={t.appSurface.inkMuted} />
        </Tap>
        {clearable && !!text && !disabled && (
          <Tap accessibilityLabel={`Clear ${label}`} onPress={() => onChange(null)} pressedScale={1} style={styles.clear}>
            <X size={20} color={t.appSurface.inkMuted} />
          </Tap>
        )}
      </View>
      {error ? (
        <View accessibilityLiveRegion="polite" style={styles.message}>
          <CircleAlert size={14} color={t.status.warnInk} />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : hint ? (
        <Text style={[s.faint, styles.hint]}>{hint}</Text>
      ) : null}

      {/* Other than Android the system picker is a control to draw, not a dialog to open, so it sits in a sheet. */}
      <Sheet
        visible={sheetOpen}
        title={label}
        onClose={() => setSheetOpen(false)}
        footer={<Button label="Done" onPress={() => { setSheetOpen(false); commit(draft, draft); }} />}
      >
        <DateTimePicker
          value={draft}
          mode={mode}
          display="spinner"
          is24Hour
          minimumDate={minDate}
          maximumDate={maxDate}
          themeVariant={scheme}
          onChange={(_event, picked) => { if (picked) setDraft(picked); }}
        />
      </Sheet>
    </View>
  );
}

const useStyles = themedStyles(({ t }) => ({
  label: { fontSize: fontSize.small, fontWeight: "600", color: t.appSurface.ink, marginBottom: 6 },
  box: { flexDirection: "row", alignItems: "center", borderRadius: t.radius.lg, backgroundColor: t.appSurface.card },
  open: { flex: 1, minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, borderRadius: t.radius.lg },
  value: { flex: 1, fontSize: fontSize.lead },
  clear: { ...HIT, alignItems: "center", justifyContent: "center", borderRadius: t.radius.lg },
  off: { opacity: 0.5 },
  message: { flexDirection: "row", alignItems: "flex-start", gap: 6, marginTop: 6 },
  errorText: { flex: 1, fontSize: fontSize.caption, lineHeight: 17, color: t.status.warnInk },
  hint: { marginTop: 6 },
}));
