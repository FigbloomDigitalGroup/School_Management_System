import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { CONTROL_FONT_SCALE, fontSize, HIT } from "../theme";
import { Button } from "./Button";
import { Sheet } from "./Sheet";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";

export interface ConfirmSheetProps {
  visible: boolean;
  /** The question, as a short sentence: "Delete this homework?". */
  title: string;
  /** In plain words: what will happen, to whom, and whether it can be undone. Read aloud with the title. */
  body: string;
  /** Names the action, never "OK" or "Yes": "Delete", "Send to parents". */
  confirmLabel?: string;
  cancelLabel?: string;
  /** `destructive` is for something that cannot be taken back (delete, remove, sign out): the confirm button turns red, in words and in colour. */
  tone?: "default" | "destructive";
  /** The confirmed action is running. Both buttons are off, the confirm label keeps its width under a spinner, and the sheet cannot be dismissed. */
  loading?: boolean;
  onConfirm: () => void;
  /** Cancel button, backdrop, back button and the close control all land here. */
  onCancel: () => void;
}

/**
 * The confirm step before something that matters: a title, what will happen in plain words, and two buttons.
 * A destructive one uses the `bad` status colours, with the action's name on the button so the red is never the
 * only warning. Confirm is first, then Cancel, full width, so neither is a small target. While `loading` neither
 * button works and the sheet will not close, so the action cannot be run twice or abandoned half way.
 */
export function ConfirmSheet({ visible, title, body, confirmLabel = "Confirm", cancelLabel = "Cancel", tone = "default", loading = false, onConfirm, onCancel }: ConfirmSheetProps) {
  const { s } = useTheme();

  return (
    <Sheet
      visible={visible}
      title={title}
      onClose={onCancel}
      dismissable={!loading}
      footer={
        <>
          {tone === "destructive"
            ? <DestructiveButton label={confirmLabel} loading={loading} onPress={onConfirm} />
            : <Button label={confirmLabel} loading={loading} onPress={onConfirm} />}
          <Button variant="secondary" label={cancelLabel} disabled={loading} onPress={onCancel} />
        </>
      }
    >
      <Text style={s.body}>{body}</Text>
    </Sheet>
  );
}

/**
 * White on the bad red is fine in light and unreadable in dark (the dark `badInk` is a pale salmon), so this is not a
 * filled button: it is the tinted `badBg` with a `badInk` edge and label, which clears 4.5:1 for the label and 3:1 for
 * the edge in both schemes. Same loading rule as Button: the label stays, hidden, under the spinner.
 */
function DestructiveButton({ label, loading, onPress }: { label: string; loading: boolean; onPress: () => void }) {
  const { t } = useTheme();
  const styles = useStyles();
  return (
    <Tap
      accessibilityState={{ disabled: loading, busy: loading }}
      disabled={loading}
      onPress={onPress}
      ripple={t.status.badLine}
      style={styles.button}
    >
      <Text maxFontSizeMultiplier={CONTROL_FONT_SCALE} style={[styles.label, loading && styles.hidden]}>{label}</Text>
      {loading && (
        <View pointerEvents="none" style={styles.spinner}>
          <ActivityIndicator color={t.status.badInk} />
        </View>
      )}
    </Tap>
  );
}

const useStyles = themedStyles(({ t }) => ({
  button: {
    ...HIT, borderRadius: t.radius.lg, paddingVertical: 15, paddingHorizontal: 16, alignItems: "center", justifyContent: "center",
    backgroundColor: t.status.badBg, borderWidth: 1.5, borderColor: t.status.badInk,
  },
  label: { fontSize: fontSize.lead, fontWeight: "600", color: t.status.badInk },
  hidden: { opacity: 0 },
  spinner: { ...StyleSheet.absoluteFillObject, alignItems: "center", justifyContent: "center" },
}));
