import { isNotOnApiError } from "@figbloom/shared";

/**
 * Starts a live feed that the API build does not have (calls and live classes are not in the API contract), as the screens' effects need
 * it: the stop function when there is a feed, a function that does nothing when the feed is "not on the new system yet". Any other
 * failure is still thrown. A `subscribe*` that throws inside an effect would take the whole screen down with it.
 */
export function subscribeSafely(subscribe: () => () => void): () => void {
  try {
    return subscribe();
  } catch (err) {
    if (isNotOnApiError(err)) return () => {};
    throw err;
  }
}
