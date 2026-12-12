import { useState } from "react";
import { Linking, Text, View } from "react-native";
import {
  accountCapabilities,
  apiDeleteOwnAccount,
  DELETE_ACCOUNT_URL,
  PRIVACY_POLICY_URL,
  userMessage,
} from "@figbloom/shared";
import { signOutOfThisPhone } from "../lib/signOut";
import { fontSize } from "../theme";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Sheet } from "../ui/Sheet";
import { Tap } from "../ui/Tap";
import { useTheme } from "../ui/ThemeContext";

/**
 * "Your data", for an Account screen: the privacy policy and account deletion.
 * On Supabase builds both open the store listing URLs in the browser. On the API build,
 * "Delete my account or data" opens an in-app confirmation sheet (FIG-1877) requiring `DELETE`.
 */
export function PrivacyLinks({ tint }: { tint: string }) {
  const { t, s, accentInk } = useTheme();
  const canDeleteInApp = accountCapabilities().deleteOwnAccount;

  const [sheetOpen, setSheetOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const ready = confirmation.trim() === "DELETE";

  function openDeleteSheet() {
    setConfirmation("");
    setReason("");
    setError("");
    setSheetOpen(true);
  }

  async function confirmDelete() {
    if (!ready || busy) return;
    setError("");
    setBusy(true);
    try {
      await apiDeleteOwnAccount(reason);
      setSheetOpen(false);
      await signOutOfThisPhone();
    } catch (err) {
      setError(userMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const rows = [
    {
      key: "privacy",
      label: "Privacy policy",
      note: "What the app collects, and why.",
      actionText: "Open",
      accessibilityRole: "link" as const,
      onPress: () => void Linking.openURL(PRIVACY_POLICY_URL).catch(() => {}),
    },
    {
      key: "delete",
      label: "Delete my account or data",
      note: canDeleteInApp ? "Permanently disable your login and remove profile details." : "How to ask your school and us.",
      actionText: canDeleteInApp ? "Delete" : "Open",
      accessibilityRole: (canDeleteInApp ? "button" : "link") as "button" | "link",
      onPress: canDeleteInApp ? openDeleteSheet : () => void Linking.openURL(DELETE_ACCOUNT_URL).catch(() => {}),
    },
  ];

  return (
    <>
      <Text style={[s.h2, { marginTop: 20, marginBottom: 8 }]}>Your data</Text>
      <View style={[s.card, { padding: 0 }]}>
        {rows.map((r, i) => (
          <Tap
            key={r.key}
            accessibilityRole={r.accessibilityRole}
            accessibilityLabel={r.label}
            onPress={r.onPress}
            style={{
              minHeight: 56, padding: 14, flexDirection: "row", alignItems: "center", gap: 10,
              borderTopWidth: i ? 1 : 0, borderTopColor: t.appSurface.lineSoft,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ color: t.appSurface.ink, fontSize: 13.5, fontWeight: "500" }}>{r.label}</Text>
              <Text style={s.faint}>{r.note}</Text>
            </View>
            <Text style={{ fontSize: 13, fontWeight: "600", color: r.key === "delete" && canDeleteInApp ? t.status.badInk : accentInk(tint) }}>
              {r.actionText}
            </Text>
          </Tap>
        ))}
      </View>

      <Sheet
        visible={sheetOpen}
        title="Delete my account"
        onClose={() => { if (!busy) setSheetOpen(false); }}
        dismissable={!busy}
        footer={
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Button
              variant="secondary"
              label="Cancel"
              disabled={busy}
              onPress={() => setSheetOpen(false)}
              style={{ flex: 1 }}
            />
            <Button
              variant="primary"
              tint={t.status.badInk}
              label="Delete account"
              loading={busy}
              disabled={!ready || busy}
              onPress={() => void confirmDelete()}
              style={{ flex: 1 }}
            />
          </View>
        }
      >
        <Text style={{ fontSize: fontSize.body, lineHeight: 20, color: t.appSurface.inkMuted, marginBottom: 14 }}>
          This permanently disables your login and removes your personal profile details. School records such as fee
          receipts, attendance registers, and exam marks remain with your school. You may be asked to confirm your
          password or two-step code.
        </Text>
        <Field
          label="Type DELETE to confirm"
          placeholder="DELETE"
          autoCapitalize="characters"
          autoCorrect={false}
          value={confirmation}
          onChangeText={(v) => { setConfirmation(v); if (error) setError(""); }}
          error={error || undefined}
        />
        <Field
          label="Reason (optional)"
          placeholder="Why are you leaving? (optional)"
          value={reason}
          onChangeText={setReason}
          style={{ marginTop: 12 }}
        />
      </Sheet>
    </>
  );
}
