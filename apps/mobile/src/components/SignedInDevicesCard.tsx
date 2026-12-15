import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { apiListMySessions, apiRevokeMySession, onApi, userMessage, type ApiUserSession } from "@figbloom/shared";
import { Tap } from "../ui/Tap";
import { useTheme } from "../ui/ThemeContext";

function formatSessionWhen(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * Signed-in sessions card for API builds (`GET/DELETE /v1/me/sessions`, FIG-1878).
 * Lets parents and drivers inspect active phones/browsers and sign out another device.
 */
export function SignedInDevicesCard({ tint }: { tint: string }) {
  const { t, s, accentInk } = useTheme();
  const [sessions, setSessions] = useState<ApiUserSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!onApi()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await apiListMySessions();
      setSessions(list);
    } catch (err) {
      setError(userMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!onApi()) return null;

  async function signOutDevice(sessionId: string) {
    setRevokingId(sessionId);
    setError(null);
    try {
      await apiRevokeMySession(sessionId);
      setSessions((prev) => prev.filter((row) => row.id !== sessionId));
    } catch (err) {
      setError(userMessage(err));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <>
      <Text style={[s.h2, { marginTop: 20, marginBottom: 8 }]}>Signed-in devices</Text>
      <View style={s.card}>
        {loading ? (
          <ActivityIndicator color={accentInk(tint)} />
        ) : error ? (
          <View style={{ gap: 6 }}>
            <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{error}</Text>
            <Tap accessibilityRole="button" onPress={() => void load()}>
              <Text style={[s.small, { fontWeight: "600", color: accentInk(tint) }]}>Try again</Text>
            </Tap>
          </View>
        ) : sessions.length === 0 ? (
          <Text style={s.small}>No active sessions found.</Text>
        ) : (
          sessions.map((row, idx) => {
            const label = row.deviceLabel ?? (row.kind === "device" ? "Phone app" : "Web browser");
            const lastBorder = idx === sessions.length - 1;
            return (
              <View
                key={row.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingVertical: 10,
                  borderBottomWidth: lastBorder ? 0 : 1,
                  borderBottomColor: t.appSurface.lineSoft,
                }}
              >
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Text style={{ color: t.appSurface.ink, fontSize: 13.5, fontWeight: "600" }}>{label}</Text>
                    {row.current && (
                      <Text
                        style={{
                          fontSize: 10.5,
                          fontWeight: "600",
                          color: accentInk(tint),
                          backgroundColor: t.appSurface.page,
                          paddingHorizontal: 6,
                          paddingVertical: 2,
                          borderRadius: 6,
                        }}
                      >
                        This phone
                      </Text>
                    )}
                  </View>
                  <Text style={s.faint}>
                    Last active {formatSessionWhen(row.lastSeenAt)} · Expires {formatSessionWhen(row.expiresAt)}
                  </Text>
                </View>
                {!row.current && (
                  <Tap
                    accessibilityRole="button"
                    disabled={revokingId === row.id}
                    onPress={() => void signOutDevice(row.id)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: t.appSurface.line,
                      opacity: revokingId === row.id ? 0.5 : 1,
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: "600", color: t.status.warnInk }}>
                      {revokingId === row.id ? "Signing out…" : "Sign out"}
                    </Text>
                  </Tap>
                )}
              </View>
            );
          })
        )}
      </View>
    </>
  );
}
