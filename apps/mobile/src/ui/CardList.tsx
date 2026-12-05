import type { ReactNode } from "react";
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { ChevronRight, type LucideIcon } from "lucide-react-native";
import { Skeleton } from "../components/Skeleton";
import { HIT } from "../theme";
import { EmptyState } from "./StateView";
import { Tap } from "./Tap";
import { themedStyles, useTheme } from "./ThemeContext";

/** One row of a CardList, as data. */
export interface CardRow {
  /** Stable and unique within the list. */
  key: string;
  title: string;
  subtitle?: string;
  /** Short lines under the subtitle, one fact each ("Due Fri 13 Nov", "12 of 30 handed in"). Keep to three or four: a card is not a table. */
  meta?: readonly string[];
  /** Drawn at the end of the card: a status pill, an amount. When the card is pressable keep it display-only, since a button inside a button cannot be reached. */
  trailing?: ReactNode;
  /** Makes the whole card a button (44dp or more) with a chevron at its end. */
  onPress?: () => void;
  /** What a screen reader says for a pressable card. Defaults to the title, subtitle and meta lines read in order. */
  accessibilityLabel?: string;
  accessibilityHint?: string;
}

export interface CardListProps {
  rows: readonly CardRow[];
  /** The first load is under way and there are no rows yet: shows skeleton cards. Once there are rows it is ignored (paging and refreshing show their own progress), so a refresh never blanks the list. */
  loading?: boolean;
  /** How many skeleton cards to draw while loading. */
  skeletonRows?: number;
  emptyTitle?: string;
  emptyBody?: string;
  emptyIcon?: LucideIcon;
  /** What to do about an empty list ("Add homework"). */
  emptyAction?: ReactNode;
  /** Under the last card, only when there are cards: a LoadMore, usually. */
  footer?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * Rows drawn as cards, in place of the table the web page shows: a title, a subtitle, a few short facts and something at
 * the end, each row optionally a button. It is a plain View of cards, not a FlatList, on purpose: phone screens put it inside
 * their own ScrollView, under a header and filters and above a LoadMore footer, and a VirtualizedList nested in a
 * ScrollView is a warning that gives up its virtualisation anyway. The API pages its lists (at most 200 a page, then
 * "load more"), so the cards on screen stay bounded. A screen that does need windowing can use `CardRowView` as the
 * `renderItem` of its own FlatList and keep the same look. Empty and first-load states are built in.
 */
export function CardList({ rows, loading = false, skeletonRows = 4, emptyTitle = "Nothing here yet", emptyBody, emptyIcon, emptyAction, footer, style }: CardListProps) {
  const { s } = useTheme();
  const styles = useStyles();

  if (rows.length === 0 && loading) {
    return (
      <View accessible accessibilityLabel="Loading" accessibilityLiveRegion="polite" accessibilityState={{ busy: true }} style={[styles.list, style]}>
        {Array.from({ length: skeletonRows }, (_, i) => (
          <View key={i} style={[s.card, styles.skeleton]}>
            <Skeleton width="55%" height={16} />
            <Skeleton width="35%" height={12} />
            <Skeleton width="70%" height={12} />
          </View>
        ))}
      </View>
    );
  }
  if (rows.length === 0) {
    return <EmptyState icon={emptyIcon} title={emptyTitle} body={emptyBody} action={emptyAction} />;
  }
  return (
    <View style={[styles.list, style]}>
      {rows.map((row) => <CardRowView key={row.key} row={row} />)}
      {footer}
    </View>
  );
}

/** One card. Exported for a screen that draws its list with its own FlatList. */
export function CardRowView({ row }: { row: CardRow }) {
  const { t, s } = useTheme();
  const styles = useStyles();
  const { title, subtitle, meta = [], trailing, onPress } = row;

  const content = (
    <>
      <View style={styles.text}>
        <Text style={s.h2}>{title}</Text>
        {!!subtitle && <Text style={s.small}>{subtitle}</Text>}
        {meta.map((line, i) => <Text key={i} style={s.faint}>{line}</Text>)}
      </View>
      {trailing}
      {!!onPress && <ChevronRight size={20} color={t.appSurface.inkMuted} />}
    </>
  );

  if (!onPress) return <View style={[s.card, styles.card]}>{content}</View>;
  return (
    <Tap
      accessibilityLabel={row.accessibilityLabel ?? [title, subtitle, ...meta].filter(Boolean).join(". ")}
      accessibilityHint={row.accessibilityHint}
      onPress={onPress}
      pressedScale={0.99}
      style={[s.card, styles.card, HIT]}
    >
      {content}
    </Tap>
  );
}

const useStyles = themedStyles(() => ({
  list: { gap: 10 },
  card: { flexDirection: "row", alignItems: "center", gap: 12 },
  text: { flex: 1, gap: 2 },
  skeleton: { gap: 10 },
}));
