import { ScrollView, Text, View } from "react-native";
import { groupNav } from "@figbloom/shared";
import { ConsoleSwitcher } from "../../components/ConsoleSwitcher";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { ConsoleScreen } from "../../consoleScreens";
import { accentFor } from "../../theme";
import { CardList, type CardRow } from "../../ui/CardList";
import { useTheme } from "../../ui/ThemeContext";

export interface ConsoleHomeProps {
  accent: string;
  /** The console's name ("Staff console"), with the person and where they are in its second line. */
  title: string;
  context: string;
  person: string;
  /** A line under the header when the console has something to say first (an organization still waiting for approval). */
  notice?: string;
  screens: readonly ConsoleScreen[];
  onOpen: (screen: ConsoleScreen) => void;
}

/**
 * The front of a console that is a shell for now: its areas as cards, grouped under the web console's headings. A card opens the
 * phone's own screen for that area if there is one, and otherwise the page that says it is not on the phone yet (the caller
 * decides which). A person who holds more than one console has the switcher under the list.
 */
export function ConsoleHome({ accent, title, context, person, notice, screens, onOpen }: ConsoleHomeProps) {
  const { s } = useTheme();
  const a = accentFor(accent);
  const sections = groupNav(screens);

  const rows = (items: ConsoleScreen[]): CardRow[] => items.map((screen) => ({
    key: screen.to,
    title: screen.label,
    subtitle: screen.blurb,
    // Display only, and said in words: a card is a button, and a button inside a button cannot be reached.
    trailing: screen.phone ? undefined : <Text style={s.faint}>On the web</Text>,
    onPress: () => onOpen(screen),
    accessibilityLabel: `${screen.label}. ${screen.blurb}.${screen.phone ? "" : " Not on the phone yet."}`,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title={title} sub={`${person} · ${context}`} color={a.deep} />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
        {!!notice && <Text accessibilityRole="alert" style={s.small}>{notice}</Text>}
        {sections.length === 0 && <CardList rows={[]} emptyTitle="Nothing to open yet" emptyBody="This console has no areas for you on the phone." />}
        {sections.map((section) => (
          <View key={section.label ?? "top"} style={{ gap: 8 }}>
            {!!section.label && <Text accessibilityRole="header" style={s.h2}>{section.label}</Text>}
            <CardList rows={rows(section.items)} />
          </View>
        ))}
        <ConsoleSwitcher />
      </ScrollView>
    </View>
  );
}
