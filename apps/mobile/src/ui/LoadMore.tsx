import { ActivityIndicator, Text, View } from "react-native";
import { CircleAlert } from "lucide-react-native";
import { Button } from "./Button";
import { themedStyles, useTheme } from "./ThemeContext";

export interface LoadMoreProps {
  /** The last page came with more behind it. */
  hasMore: boolean;
  /** The next page is being fetched. */
  loading: boolean;
  /** Plain words for why the last fetch failed ("Couldn't load more."), or null/undefined/"" for no failure. */
  error?: string | null;
  /** The person asked for the next page. The screen holds the API's opaque cursor, not this component. */
  onLoadMore: () => void;
  /** The person asked to try the failed page again. Defaults to `onLoadMore`, which is the same request. */
  onRetry?: () => void;
}

/**
 * The foot of a paged list. A "Load more" button while there is more; a spinner and "Loading more" while the page is on
 * its way (read out politely, and the button gone so it cannot be pressed twice); the reason and a "Try again" in place
 * of both when the page failed, so a failure never looks like the end of the list; and nothing at all once the list is complete.
 * Loading wins over an error, since a retry in progress is no longer a failure.
 */
export function LoadMore({ hasMore, loading, error, onLoadMore, onRetry }: LoadMoreProps) {
  const { t } = useTheme();
  const styles = useStyles();

  if (loading) {
    return (
      <View accessible accessibilityLabel="Loading more" accessibilityLiveRegion="polite" accessibilityState={{ busy: true }} style={styles.row}>
        <ActivityIndicator color={t.appSurface.inkMuted} />
        <Text style={styles.note}>Loading more</Text>
      </View>
    );
  }
  if (error) {
    return (
      <View accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.failed}>
        <View style={styles.row}>
          <CircleAlert size={16} color={t.status.badText} />
          <Text style={styles.problem}>{error}</Text>
        </View>
        <Button variant="secondary" label="Try again" onPress={onRetry ?? onLoadMore} />
      </View>
    );
  }
  if (hasMore) return <Button variant="secondary" label="Load more" onPress={onLoadMore} />;
  return null;
}

const useStyles = themedStyles(({ t }) => ({
  row: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 14 },
  note: { fontSize: 13, color: t.appSurface.inkMuted },
  failed: { gap: 4 },
  problem: { flexShrink: 1, fontSize: 13, color: t.status.badText },
}));
