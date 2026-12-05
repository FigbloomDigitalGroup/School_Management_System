import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { Clock } from "lucide-react-native";
import { fontSize } from "../theme";
import { formatCountdown, spokenCountdown } from "./lockout";
import { useTheme } from "./ThemeContext";

/**
 * "Too many tries" with the time left, shown while an attempt is locked out. The words are in a live region and never
 * change, so a screen reader says them once when the notice appears; the ticking time sits outside it (a live region
 * that changed every second would be read out every second) and is read, in words, when someone moves to it.
 */
export function LockoutNotice({ secondsLeft, style }: { secondsLeft: number; style?: StyleProp<ViewStyle> }) {
  const { t, s } = useTheme();
  return (
    <View style={[s.banner, style]}>
      <Clock size={18} color={t.brand.orangeInk} />
      <View style={styles.text}>
        <View accessibilityLiveRegion="polite">
          <Text style={[s.bannerText, styles.strong]}>Too many tries. Wait before you try again.</Text>
        </View>
        <Text accessibilityLabel={`Time left: ${spokenCountdown(secondsLeft)}`} style={[s.bannerText, styles.time]}>
          Time left: {formatCountdown(secondsLeft)}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  text: { flex: 1, gap: 2 },
  strong: { fontWeight: "600" },
  time: { fontSize: fontSize.small },
});
