import { useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import {
  apiFetchChildTimetable,
  fetchClassTimetable,
  onApi,
  type TimetableRow,
  type Weekday,
} from "@figbloom/shared";
import { accentFor, HIT } from "../../theme";
import { useChild, useChildren } from "../../data";
import { ChildSwitcher } from "../../components/ChildSwitcher";
import { SubScreen } from "../../components/SubScreen";
import { EmptyState, ErrorState } from "../../ui/StateView";
import { Tap } from "../../ui/Tap";
import { useTheme } from "../../ui/ThemeContext";

const DAYS: Weekday[] = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const DAY_LABEL: Record<Weekday, string> = {
  Mon: "Monday",
  Tue: "Tuesday",
  Wed: "Wednesday",
  Thu: "Thursday",
  Fri: "Friday",
};
const TODAY: Weekday = DAYS[(new Date().getDay() + 6) % 7] ?? "Mon";

/**
 * A child's weekly timetable for parents: one day at a time with a child
 * switcher in the header. Reads the newest published timetable on apps/api
 * or the class timetable on Supabase.
 */
export function ParentTimetable() {
  const { t, s, accentInk } = useTheme();
  const { child, index, setIndex, accent } = useChild();
  const kids = useChildren();
  const a = accentFor(accent);
  const tint = index === 0 ? a.deep : a.hex;

  const [day, setDay] = useState<Weekday>(TODAY);
  const [week, setWeek] = useState<Record<Weekday, TimetableRow[]> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    const load = async () => {
      if (onApi()) {
        const view = await apiFetchChildTimetable(child.id);
        return view ? view.week : null;
      }
      if (!child.classId) return null;
      return fetchClassTimetable(child.classId);
    };
    load()
      .then((w) => {
        if (alive) setWeek(w);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Could not load the timetable.");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [child.id, child.classId, reloadKey]);

  const rows = week ? week[day] : [];

  return (
    <SubScreen
      tint={tint}
      title="Timetable"
      sub={`${child.first}${child.cls ? ` · ${child.cls}` : ""}`}
      headerRight={<ChildSwitcher children={kids} index={index} onChange={setIndex} tint={tint} />}
    >
      {loading ? (
        <ActivityIndicator color={accentInk(tint)} style={{ marginTop: 28 }} />
      ) : error ? (
        <ErrorState title="Couldn't load the timetable" body={error} onRetry={() => setReloadKey((k) => k + 1)} />
      ) : !week ? (
        <EmptyState title="No timetable published yet" body={`When the school publishes ${child.first}'s timetable, it shows here.`} />
      ) : (
        <View style={{ gap: 14 }}>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {DAYS.map((d) => {
              const on = d === day;
              return (
                <Tap
                  key={d}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => setDay(d)}
                  style={{
                    ...HIT,
                    flex: 1,
                    borderRadius: 10,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: on ? tint : t.appSurface.lineSoft,
                  }}
                >
                  <Text style={{ fontSize: 12.5, fontWeight: "600", color: on ? "#fff" : t.appSurface.inkMuted }}>{d}</Text>
                </Tap>
              );
            })}
          </View>

          {rows.length === 0 ? (
            <EmptyState title={`No periods for ${DAY_LABEL[day]}`} body="Enjoy the breather." />
          ) : (
            rows.map(([time, subject, room, teacher], i) => (
              <View
                key={`${time}-${i}`}
                style={[s.card, { padding: 14, flexDirection: "row", alignItems: "center", gap: 12 }]}
              >
                <Text style={[s.mono, { width: 48, color: t.appSurface.inkMuted }]}>{time}</Text>
                <View style={{ width: 3, height: 28, borderRadius: 2, backgroundColor: accentInk(tint) }} />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: t.appSurface.ink, fontSize: 14, fontWeight: "500" }}>{subject}</Text>
                  {!!(room || teacher) && <Text style={s.faint}>{[room, teacher].filter(Boolean).join(" · ")}</Text>}
                </View>
              </View>
            ))
          )}
        </View>
      )}
    </SubScreen>
  );
}
