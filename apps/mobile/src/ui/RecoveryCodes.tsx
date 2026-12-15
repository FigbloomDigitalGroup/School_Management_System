import { Text, View } from "react-native";
import { Check } from "lucide-react-native";
import { fontSize, HIT } from "../theme";
import { CopyButton } from "./CopyButton";
import { spellOut } from "./mfaCode";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";

/**
 * The recovery codes the server hands out, shown once: a numbered list in a type that tells 0 from O, a button to copy them
 * all, and the "I have saved these" box the person ticks before the screen lets them go on. The parent owns `saved`, so it
 * can keep its own button off until it is ticked. The codes are in memory only for as long as this is on screen, and are
 * never logged.
 */
export function RecoveryCodes({ codes, saved, onSavedChange }: { codes: string[]; saved: boolean; onSavedChange: (saved: boolean) => void }) {
  const { t, s } = useTheme();
  const styles = useStyles();

  return (
    <View style={styles.wrap}>
      <View style={styles.list} testID="recovery-codes">
        {codes.map((code, i) => (
          <View key={code} accessible accessibilityLabel={`Code ${i + 1}: ${spellOut(code, 3)}`} style={s.row}>
            <Text style={styles.index}>{i + 1}.</Text>
            <Text selectable style={styles.code}>{code}</Text>
          </View>
        ))}
      </View>
      <CopyButton label="Copy all codes" copiedNotice="Recovery codes copied" text={codes.join("\n")} />
      <Tap
        accessibilityRole="checkbox"
        accessibilityState={{ checked: saved }}
        onPress={() => onSavedChange(!saved)}
        pressedScale={1}
        style={styles.check}
      >
        <View style={[styles.box, saved && styles.boxOn]}>{saved && <Check size={16} color={t.appSurface.card} />}</View>
        <Text style={styles.checkLabel}>I have saved my recovery codes</Text>
      </Tap>
    </View>
  );
}

const useStyles = themedStyles(({ t }) => ({
  wrap: { gap: 12 },
  list: { gap: 8, padding: 14, borderRadius: t.radius.lg, borderWidth: 1, borderColor: t.appSurface.line, backgroundColor: t.appSurface.lineSoft },
  index: { width: 24, fontSize: fontSize.small, color: t.appSurface.inkMuted },
  code: { fontFamily: "monospace", fontSize: fontSize.lead, letterSpacing: 0.5, color: t.appSurface.ink },
  check: { ...HIT, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 6 },
  box: { width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: t.appSurface.ink, alignItems: "center", justifyContent: "center", backgroundColor: t.appSurface.card },
  boxOn: { backgroundColor: t.appSurface.ink },
  checkLabel: { flex: 1, fontSize: fontSize.body, color: t.appSurface.ink },
}));
