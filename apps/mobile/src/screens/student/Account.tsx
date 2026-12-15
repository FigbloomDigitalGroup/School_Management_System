import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { fetchMyAccountSummary, requireMyUserId } from "@figbloom/shared";
import { accentFor } from "../../theme";
import { useStudentData } from "../../studentData";
import { FingerprintSetting } from "../../components/FingerprintSetting";
import { PrivacyLinks } from "../../components/PrivacyLinks";
import { Skeleton } from "../../components/Skeleton";
import { Tap } from "../../ui/Tap";
import { AppearanceSetting } from "../../ui/AppearanceSetting";
import { useTheme } from "../../ui/ThemeContext";
import { signOutOfThisPhone } from "../../lib/signOut";

interface Profile {
  fullName: string;
  tenantName: string | null;
}

/** A student's only way to sign out — mirrors the parent app's Account tab. */
export function StudentAccount() {
  const { t, s } = useTheme();
  const { data, accent } = useStudentData();
  const a = accentFor(accent);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  /** Without this a failed fetch leaves the skeleton pulsing forever. */
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const userId = await requireMyUserId();
      if (!alive) return;
      const account = await fetchMyAccountSummary(userId);
      if (alive) setProfile({ fullName: account.fullName, tenantName: account.tenantName });
    })().catch((err: unknown) => {
      if (alive) setError(err instanceof Error ? `Could not load your details: ${err.message}` : "Could not load your details.");
    });
    return () => { alive = false; };
  }, []);

  async function signOut() {
    setSigningOut(true);
    try { await signOutOfThisPhone(); } finally { setSigningOut(false); }
  }

  return (
    <View style={s.screen}>
      <View style={[s.header, { backgroundColor: a.deep }]}>
        <Text style={s.headerTitle}>Account</Text>
        <Text style={s.headerSub}>{profile?.tenantName ? `Signed in as a student at ${profile.tenantName}` : "Your details"}</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <View style={s.card}>
          {profile ? <Text style={s.h2}>{profile.fullName}</Text>
            : error ? <Text style={[s.small, { color: t.status.badText }]}>{error}</Text>
            : <Skeleton width="55%" height={15} style={{ marginVertical: 2 }} />}
          <Text style={[s.small, { marginTop: 4 }]}>{data.className}</Text>
        </View>

        <AppearanceSetting tint={a.deep} />
        <FingerprintSetting tint={a.deep} />

        <PrivacyLinks tint={a.deep} />

        <Tap
          accessibilityRole="button"
          disabled={signingOut}
          onPress={signOut}
          style={[s.primary, { backgroundColor: t.appSurface.card, borderWidth: 1, borderColor: t.appSurface.line, marginTop: 24, opacity: signingOut ? 0.6 : 1 }]}
        >
          <Text style={{ fontSize: 15, fontWeight: "600", color: t.status.warnInk }}>
            {signingOut ? "Signing out…" : "Sign out"}
          </Text>
        </Tap>
      </ScrollView>
    </View>
  );
}
