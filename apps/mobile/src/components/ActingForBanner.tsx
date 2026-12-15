import { Text, View } from "react-native";
import { HIT } from "../theme";
import { Tap } from "../ui/Tap";
import { useTheme } from "../ui/ThemeContext";

export interface ActingForBannerProps {
  orgName: string;
  schoolName: string;
  onExit: () => void;
}

/**
 * Sticky banner shown while an organization administrator is acting inside one
 * of their member schools (`FIG-1929`, mirrors `apps/web/src/components/ConsoleShell.tsx`).
 */
export function ActingForBanner({ orgName, schoolName, onExit }: ActingForBannerProps) {
  const { t, s } = useTheme();
  return (
    <View
      accessibilityRole="alert"
      style={{
        backgroundColor: t.brand.orangeSoft,
        borderBottomWidth: 1,
        borderBottomColor: t.brand.orangeLine,
        paddingHorizontal: 16,
        paddingVertical: 10,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      <Text style={[s.small, { flex: 1, color: t.brand.orangeInk }]}>
        Acting for <Text style={{ fontWeight: "700" }}>{orgName}</Text> inside{" "}
        <Text style={{ fontWeight: "700" }}>{schoolName}</Text> — you are not this school's own admin.
      </Text>
      <Tap
        accessibilityRole="button"
        onPress={onExit}
        style={{
          ...HIT,
          justifyContent: "center",
          paddingHorizontal: 8,
        }}
      >
        <Text style={{ fontSize: 12.5, fontWeight: "700", color: t.brand.orangeInk, textDecorationLine: "underline" }}>
          Exit to organization
        </Text>
      </Tap>
    </View>
  );
}
