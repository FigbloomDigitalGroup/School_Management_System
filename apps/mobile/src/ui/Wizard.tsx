import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { fontSize } from "../theme";
import { Button } from "./Button";
import { themedStyles, useTheme } from "./ThemeContext";
import { primaryAction, stepAfter, stepBefore, wizardPosition } from "./wizardSteps";

export interface WizardStep {
  /** Stable and unique. A step's content is remounted when the key changes, not when it is merely revisited. */
  key: string;
  /** Shown above the step as its heading. */
  title: string;
  content: ReactNode;
  /** False while this step is not filled in enough to move on (or, on the last step, to finish). Defaults to true. */
  canContinue?: boolean;
}

export interface WizardProps {
  steps: readonly WizardStep[];
  /** Called from the last step's button. May be async: the button shows progress and everything else waits until it settles. Handle failure inside it (a message on the step); a rejection only stops the progress. */
  onFinish: () => void | Promise<void>;
  nextLabel?: string;
  backLabel?: string;
  /** Names the end: "Send", "Save homework". Defaults to "Finish". */
  finishLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * A flow broken into steps, one at a time: "Step 2 of 4", a progress bar, the step's heading and content, and Back / Next
 * (Finish on the last). The parent owns everything the person enters, as ordinary state read by each step's `content`, so
 * Back never loses anything: only the step on show is mounted, and what it shows comes from the parent. Next is off until
 * the step says it can continue. Progress is told three ways: the words "Step 2 of 4", filled against hollow segments, and a
 * progress value for a screen reader; the words are announced when the step changes. It fills its parent, with the steps
 * scrolling and the buttons pinned underneath, so give it a bounded height: a screen, or a tall Sheet.
 */
export function Wizard({ steps, onFinish, nextLabel = "Next", backLabel = "Back", finishLabel = "Finish", style }: WizardProps) {
  const { s } = useTheme();
  const styles = useStyles();
  const [at, setAt] = useState(0);
  const [finishing, setFinishing] = useState(false);

  const position = wizardPosition(at, steps.length);
  const step = steps[position.index];
  const action = primaryAction(position, step?.canContinue ?? true);

  async function finish() {
    if (finishing) return;
    setFinishing(true);
    try {
      await onFinish();
    } catch {
      // onFinish reports its own failure; all this has to do is stop the progress so the person can try again.
    } finally {
      setFinishing(false);
    }
  }

  if (!step) return null;
  return (
    <View style={[styles.root, style]}>
      <View style={styles.header}>
        <Text accessibilityLiveRegion="polite" style={styles.count}>{position.label}</Text>
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={`${position.label}, ${step.title}`}
          accessibilityValue={{ min: 1, max: position.total, now: position.index + 1, text: position.label }}
          style={styles.bar}
        >
          {steps.map((other, i) => (
            // Reached steps are filled; the ones still to come are hollow and thinner, so the bar is legible without colour.
            <View key={other.key} style={[styles.segment, i <= position.index ? styles.reached : styles.ahead, i === position.index && styles.here]} />
          ))}
        </View>
        <Text accessibilityRole="header" style={[s.h2, styles.title]}>{step.title}</Text>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" style={styles.body} contentContainerStyle={styles.bodyContent}>
        <View key={step.key}>{step.content}</View>
      </ScrollView>
      <View style={styles.footer}>
        {!position.first && <Button variant="secondary" label={backLabel} disabled={finishing} onPress={() => setAt(stepBefore(position.index, steps.length))} style={styles.back} />}
        <Button
          label={position.last ? finishLabel : nextLabel}
          disabled={action === "blocked"}
          loading={finishing}
          onPress={() => (action === "finish" ? void finish() : setAt(stepAfter(position.index, steps.length)))}
          style={styles.primary}
        />
      </View>
    </View>
  );
}

const useStyles = themedStyles(({ t }) => ({
  root: { flex: 1 },
  header: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8, gap: 8 },
  count: { fontSize: fontSize.small, fontWeight: "600", color: t.appSurface.inkMuted },
  bar: { flexDirection: "row", gap: 4, alignItems: "center" },
  segment: { flex: 1, borderRadius: 4, borderWidth: 2, borderColor: t.appSurface.ink },
  reached: { height: 8, backgroundColor: t.appSurface.ink },
  ahead: { height: 6, backgroundColor: "transparent", borderColor: t.appSurface.field },
  here: { height: 10 },
  title: { fontSize: fontSize.title },
  body: { flex: 1 },
  bodyContent: { padding: 16, gap: 14 },
  footer: { flexDirection: "row", gap: 10, padding: 16, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.appSurface.line },
  back: { flex: 1 },
  primary: { flex: 2 },
}));
