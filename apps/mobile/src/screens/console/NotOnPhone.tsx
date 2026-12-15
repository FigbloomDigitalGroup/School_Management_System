import { Linking, ScrollView, Text, View } from "react-native";
import { ScreenHeader } from "../../components/ScreenHeader";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { useTheme } from "../../ui/ThemeContext";

/**
 * Where a console's area leads when the phone has no screen for it yet: it names the area and says where to find it. The
 * console's real screens come a part at a time; until each lands, its row opens this instead of being missing.
 */
export function NotOnPhone({ accent, area, blurb, url }: { accent: string; area: string; blurb?: string; url: string }) {
  const { s } = useTheme();
  const a = accentFor(accent);
  return (
    <View style={s.screen}>
      <ScreenHeader title={area} color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <View style={[s.card, { gap: 8 }]}>
          <Text style={s.h2}>{area} is not on the phone yet</Text>
          {!!blurb && <Text style={s.small}>{blurb}.</Text>}
          <Text style={s.small}>You can open it on the web, signed in as you.</Text>
          <Button label="Open it on the web" onPress={() => void Linking.openURL(url).catch(() => {})} tint={a.deep} style={{ marginTop: 8 }} />
        </View>
      </ScrollView>
    </View>
  );
}
