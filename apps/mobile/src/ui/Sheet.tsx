import { useEffect, useRef, type ReactNode } from "react";
import { AccessibilityInfo, Animated, Easing, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { X } from "lucide-react-native";
import { fontSize, HIT } from "../theme";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";
import { useReducedMotion } from "./useReducedMotion";

export interface SheetProps {
  visible: boolean;
  /** Names the sheet. Shown at the top, read out when the sheet opens, and what the close control belongs to. */
  title: string;
  /** Asked for by the backdrop, the Android back button and the close control. The parent then sets `visible` to false. */
  onClose: () => void;
  children: ReactNode;
  /** Pinned under the content so it never scrolls away: the buttons of a confirm step, a "clear" link. */
  footer?: ReactNode;
  /**
   * False while the sheet is busy (saving, deleting): the backdrop, the back button and the close control then do
   * nothing, so a person cannot walk away from work that is half done. The close control stays, dimmed, so nothing moves.
   */
  dismissable?: boolean;
  /**
   * Whether the content scrolls inside the sheet. Turn it off when the content is itself a list (a FlatList inside a
   * ScrollView is a warning and loses its virtualisation); it then has to size and scroll itself.
   */
  scroll?: boolean;
  /** Always as high as a sheet may be, so a list that shrinks while someone types does not drop the sheet with it. */
  tall?: boolean;
}

/** How far the panel travels as it rises. A short rise with the backdrop's fade reads as "slides up" without a full-height sweep. */
const RISE = 48;
const RISE_MS = 220;
/** The tallest a sheet gets, as a share of the window: the backdrop always stays in reach above it. */
const MAX_SHARE = 0.88;

/**
 * A panel that rises from the bottom over a dimmed backdrop, for a short task that does not deserve its own screen:
 * a confirm step, a list to choose from, a small form. It closes on a tap outside, on the Android back button and
 * on its own close control (so a person using a screen reader or a switch never depends on hitting the backdrop),
 * unless `dismissable` is false. It is a Modal, so the screen reader keeps to it; `accessibilityViewIsModal` says so on
 * iOS too, and the title is announced when it opens. Under "remove animations" it appears without the fade or the rise.
 */
export function Sheet({ visible, title, onClose, children, footer, dismissable = true, scroll = true, tall = false }: SheetProps) {
  const { t } = useTheme();
  const styles = useStyles();
  const reduceMotion = useReducedMotion();
  const { height } = useWindowDimensions();
  const rise = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (!visible) return;
    if (reduceMotion) { rise.setValue(1); return; }
    rise.setValue(0);
    Animated.timing(rise, { toValue: 1, duration: RISE_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
  }, [visible, reduceMotion, rise]);

  const close = dismissable ? onClose : undefined;
  const limit = Math.round(height * MAX_SHARE);

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      animationType={reduceMotion ? "none" : "fade"}
      // Android insists on a handler; when the sheet is busy it is one that does nothing.
      onRequestClose={close ?? noop}
      onShow={() => AccessibilityInfo.announceForAccessibility(title)}
    >
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.root}>
        {/* Not a screen-reader stop: the close control is the labelled way out, and a second "button" saying the same would only be noise. */}
        <Pressable testID="sheet-backdrop" accessible={false} importantForAccessibility="no" onPress={close} style={styles.scrim} />
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.panel,
            tall ? { height: limit } : { maxHeight: limit },
            { transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [RISE, 0] }) }] },
          ]}
        >
          <View style={styles.header}>
            <Text accessibilityRole="header" style={styles.title}>{title}</Text>
            <Tap
              accessibilityLabel="Close"
              accessibilityState={{ disabled: !dismissable }}
              disabled={!dismissable}
              onPress={onClose}
              pressedScale={1}
              style={[styles.close, !dismissable && styles.off]}
            >
              <X size={22} color={t.appSurface.inkMuted} />
            </Tap>
          </View>
          {scroll ? (
            <ScrollView keyboardShouldPersistTaps="handled" style={[styles.body, tall && styles.fill]} contentContainerStyle={styles.bodyContent}>
              {children}
            </ScrollView>
          ) : (
            <View style={[styles.body, styles.bodyContent, tall && styles.fill]}>{children}</View>
          )}
          {!!footer && <View style={styles.footer}>{footer}</View>}
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function noop() {}

const useStyles = themedStyles(({ t }) => ({
  root: { flex: 1, justifyContent: "flex-end" },
  // A scrim is black at half strength in both schemes on purpose: it dims whatever page is behind it.
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0,0,0,0.5)" },
  panel: { backgroundColor: t.appSurface.card, borderTopLeftRadius: t.radius.xl, borderTopRightRadius: t.radius.xl, overflow: "hidden" },
  header: { flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 20, paddingRight: 8, paddingTop: 8, paddingBottom: 4 },
  title: { flex: 1, fontSize: fontSize.title, fontWeight: "600", color: t.appSurface.ink },
  close: { ...HIT, alignItems: "center", justifyContent: "center", borderRadius: t.radius.lg },
  off: { opacity: 0.4 },
  body: { flexGrow: 0, flexShrink: 1 },
  fill: { flexGrow: 1 },
  bodyContent: { paddingHorizontal: 20, paddingTop: 4, paddingBottom: 20 },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.appSurface.line, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 20, gap: 10 },
}));
