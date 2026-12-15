import { useMemo, useState } from "react";
import { FlatList, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { Check, ChevronDown, CircleAlert, Search } from "lucide-react-native";
import { fontSize, HIT } from "../theme";
import { Button } from "./Button";
import { Sheet } from "./Sheet";
import { filterOptions, type SelectOption } from "./selectFilter";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";

export type { SelectOption } from "./selectFilter";

export interface SearchableSelectProps {
  /** Above the field, like Field's label, and the name a screen reader gives the field. */
  label: string;
  options: readonly SelectOption[];
  /** The `value` of the chosen option, or null for none. */
  value: string | null;
  /** Called with the chosen `value`, or with null when the person clears the choice. The sheet closes after either. */
  onChange: (value: string | null) => void;
  /** Shown in the field while nothing is chosen. */
  placeholder?: string;
  /** The title of the sheet. Defaults to the label. */
  sheetTitle?: string;
  searchPlaceholder?: string;
  /** Turns on clearing, and is the button's wording ("No class", "Clear choice"). Without it a choice, once made, can only be changed. */
  clearLabel?: string;
  /** Said when the search matches nothing. */
  emptyText?: string;
  /** Quiet help under the field. An `error` replaces it. */
  hint?: string;
  error?: string;
  disabled?: boolean;
  /** The school's accent, for the check mark on the chosen row (made readable in dark). Ink by default. */
  tint?: string;
  /** The wrapper around label, field and message: for spacing. */
  style?: StyleProp<ViewStyle>;
}

/**
 * A field that opens a sheet with a search box over a list, for a choice from too many options for a segmented control
 * or a row of pills (a class, a learner, a teacher). One choice. Typing narrows the list: case and accents are ignored,
 * and the words may come in any order across the label and the hint. The field looks and reports errors like Field. The
 * list is a radio group, so a screen reader says which row is chosen, and the chosen row has a check mark as well as a
 * heavier label. The search box is not focused for you: the keyboard would cover half the list before anyone had looked at it.
 */
export function SearchableSelect({
  label, options, value, onChange, placeholder = "Choose", sheetTitle, searchPlaceholder = "Search", clearLabel,
  emptyText = "Nothing matches that.", hint, error, disabled = false, tint, style,
}: SearchableSelectProps) {
  const { t, s, fieldLine, accentInk } = useTheme();
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const chosen = options.find((o) => o.value === value) ?? null;
  const shown = useMemo(() => filterOptions(options, query), [options, query]);
  const mark = tint ? accentInk(tint) : t.appSurface.ink;

  function show() {
    setQuery("");
    setOpen(true);
  }
  function choose(next: string | null) {
    onChange(next);
    setOpen(false);
  }

  return (
    <View style={style}>
      <Text style={styles.label}>{label}</Text>
      <Tap
        accessibilityRole="combobox"
        accessibilityLabel={`${label}, ${chosen ? chosen.label : placeholder}`}
        accessibilityHint="Opens a list you can search"
        accessibilityState={{ expanded: open, disabled }}
        disabled={disabled}
        onPress={show}
        pressedScale={1}
        style={[styles.box, { borderColor: error ? t.status.warnInk : fieldLine, borderWidth: error ? 2 : 1 }, disabled && styles.off]}
      >
        <Text numberOfLines={1} style={[styles.value, { color: chosen ? t.appSurface.ink : t.appSurface.inkFaint }]}>{chosen ? chosen.label : placeholder}</Text>
        <ChevronDown size={20} color={t.appSurface.inkMuted} />
      </Tap>
      {error ? (
        <View accessibilityLiveRegion="polite" style={styles.message}>
          <CircleAlert size={14} color={t.status.warnInk} />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : hint ? (
        <Text style={[s.faint, styles.hint]}>{hint}</Text>
      ) : null}

      <Sheet
        visible={open}
        title={sheetTitle ?? label}
        onClose={() => setOpen(false)}
        scroll={false}
        tall
        footer={clearLabel && value !== null ? <Button variant="secondary" label={clearLabel} onPress={() => choose(null)} /> : undefined}
      >
        <View style={styles.search}>
          <Search size={18} color={t.appSurface.inkMuted} />
          <TextInput
            accessibilityLabel={searchPlaceholder}
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setQuery}
            placeholder={searchPlaceholder}
            placeholderTextColor={t.appSurface.inkFaint}
            returnKeyType="search"
            style={styles.searchInput}
            value={query}
          />
        </View>
        <FlatList
          accessibilityRole="radiogroup"
          data={shown}
          extraData={value}
          keyboardShouldPersistTaps="handled"
          keyExtractor={(o) => o.value}
          ListEmptyComponent={<Text accessibilityLiveRegion="polite" style={[s.small, styles.empty]}>{emptyText}</Text>}
          renderItem={({ item }) => {
            const on = item.value === value;
            return (
              <Tap
                accessibilityRole="radio"
                accessibilityLabel={item.hint ? `${item.label}. ${item.hint}` : item.label}
                accessibilityState={{ checked: on }}
                onPress={() => choose(item.value)}
                pressedScale={1}
                style={styles.row}
              >
                <View style={styles.rowText}>
                  <Text style={{ fontSize: fontSize.lead, fontWeight: on ? "700" : "500", color: t.appSurface.ink }}>{item.label}</Text>
                  {!!item.hint && <Text style={s.faint}>{item.hint}</Text>}
                </View>
                {on && <Check size={20} color={mark} />}
              </Tap>
            );
          }}
          style={styles.list}
        />
      </Sheet>
    </View>
  );
}

const useStyles = themedStyles(({ t }) => ({
  label: { fontSize: fontSize.small, fontWeight: "600", color: t.appSurface.ink, marginBottom: 6 },
  box: { ...HIT, minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, borderRadius: t.radius.lg, backgroundColor: t.appSurface.card },
  value: { flex: 1, fontSize: fontSize.lead },
  off: { opacity: 0.5 },
  message: { flexDirection: "row", alignItems: "flex-start", gap: 6, marginTop: 6 },
  errorText: { flex: 1, fontSize: fontSize.caption, lineHeight: 17, color: t.status.warnInk },
  hint: { marginTop: 6 },
  search: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 14, borderRadius: t.radius.lg, borderWidth: 1, borderColor: t.appSurface.field, backgroundColor: t.appSurface.card },
  searchInput: { flex: 1, minHeight: 48, paddingVertical: 0, paddingRight: 12, fontSize: fontSize.lead, color: t.appSurface.ink },
  list: { marginTop: 8 },
  row: { ...HIT, minHeight: 52, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 8, paddingHorizontal: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.appSurface.line },
  rowText: { flex: 1 },
  empty: { textAlign: "center", paddingVertical: 24 },
}));
