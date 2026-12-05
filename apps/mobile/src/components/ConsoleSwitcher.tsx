import { useState } from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { ArrowLeftRight, Check } from "lucide-react-native";
import { CONSOLE_INFO } from "@figbloom/shared";
import { useConsoleSwitch } from "../lib/consoleSwitch";
import { fontSize, HIT } from "../theme";
import { Button } from "../ui/Button";
import { Sheet } from "../ui/Sheet";
import { Tap } from "../ui/Tap";
import { themedStyles, useTheme } from "../ui/ThemeContext";

/**
 * The consoles a person holds, to choose one (FIG-1904). The one on screen carries a check mark and the word "Current", so it
 * does not rest on colour alone, and is read out as the chosen radio. Choosing another switches to it and closes the sheet;
 * choosing the current one just closes it.
 */
export function ConsoleSwitcherSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { t } = useTheme();
  const styles = useStyles();
  const { current, consoles, switchTo } = useConsoleSwitch();

  return (
    <Sheet visible={visible} title="Switch console" onClose={onClose}>
      <View accessibilityRole="radiogroup" accessibilityLabel="Consoles" style={styles.list}>
        {consoles.map((id) => {
          const info = CONSOLE_INFO[id];
          const chosen = id === current;
          return (
            <Tap
              key={id}
              accessibilityRole="radio"
              accessibilityLabel={chosen ? `${info.label}, current console` : info.label}
              accessibilityHint={info.blurb}
              accessibilityState={{ checked: chosen }}
              onPress={() => { if (!chosen) switchTo(id); onClose(); }}
              pressedScale={0.99}
              style={[styles.row, chosen && styles.rowChosen]}
            >
              <View style={styles.text}>
                <Text style={styles.label}>{info.label}</Text>
                <Text style={styles.blurb}>{info.blurb}</Text>
              </View>
              {chosen && (
                <View style={styles.current}>
                  <Check size={18} color={t.appSurface.ink} />
                  <Text style={styles.currentText}>Current</Text>
                </View>
              )}
            </Tap>
          );
        })}
      </View>
    </Sheet>
  );
}

/**
 * The way into the switcher: a button that opens the sheet. It draws nothing for a person with one console, so a screen can
 * put it in place without asking first.
 */
export function ConsoleSwitcher({ style }: { style?: StyleProp<ViewStyle> }) {
  const { current, canSwitch } = useConsoleSwitch();
  const [open, setOpen] = useState(false);
  if (!canSwitch) return null;
  return (
    <>
      <Button
        variant="secondary"
        label="Switch console"
        icon={ArrowLeftRight}
        accessibilityHint={`You are in the ${CONSOLE_INFO[current].label} console.`}
        onPress={() => setOpen(true)}
        style={style}
      />
      <ConsoleSwitcherSheet visible={open} onClose={() => setOpen(false)} />
    </>
  );
}

const useStyles = themedStyles(({ t }) => ({
  list: { gap: 8 },
  row: { ...HIT, flexDirection: "row", alignItems: "center", gap: 12, padding: 14, borderRadius: t.radius.lg, borderWidth: 1, borderColor: t.appSurface.line, backgroundColor: t.appSurface.card },
  // The current row is also outlined heavier, but the check mark and the word carry the meaning.
  rowChosen: { borderWidth: 2, borderColor: t.appSurface.ink },
  text: { flex: 1, gap: 2 },
  label: { fontSize: fontSize.lead, fontWeight: "600", color: t.appSurface.ink },
  blurb: { fontSize: fontSize.small, color: t.appSurface.inkMuted },
  current: { flexDirection: "row", alignItems: "center", gap: 4 },
  currentText: { fontSize: fontSize.small, fontWeight: "600", color: t.appSurface.ink },
}));
