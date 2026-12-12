import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { FingerprintSetting } from "../../components/FingerprintSetting";
import { PrivacyLinks } from "../../components/PrivacyLinks";
import { ScreenHeader } from "../../components/ScreenHeader";
import { signOutOfThisPhone } from "../../lib/signOut";
import { accentFor } from "../../theme";
import { AppearanceSetting } from "../../ui/AppearanceSetting";
import { Button } from "../../ui/Button";
import { useTheme } from "../../ui/ThemeContext";

/**
 * Account for the consoles of people who belong to no school (an organization or platform administrator): who is signed in, the
 * look of the app, the fingerprint lock they may choose to use, the privacy links and sign-out. Changing a name or photo is on the
 * web for now: a school's staff have a profile photo stored under their school, and these people have none.
 */
export function ConsoleAccount({ accent, fullName, roleLabel }: { accent: string; fullName: string; roleLabel: string }) {
  const { s } = useTheme();
  const a = accentFor(accent);
  const [signingOut, setSigningOut] = useState(false);

  async function signOut() {
    setSigningOut(true);
    try { await signOutOfThisPhone(); } finally { setSigningOut(false); }
  }

  return (
    <View style={s.screen}>
      <ScreenHeader title="Account" sub={fullName} color={a.deep} />
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <View style={[s.card, { gap: 4 }]}>
          <Text style={s.h2}>{fullName}</Text>
          <Text style={s.small}>{roleLabel}</Text>
        </View>
        <AppearanceSetting tint={a.deep} />
        <FingerprintSetting tint={a.deep} />
        <PrivacyLinks tint={a.deep} />
        <Button variant="secondary" label="Sign out" loading={signingOut} onPress={() => void signOut()} style={{ marginTop: 16 }} />
      </ScrollView>
    </View>
  );
}
