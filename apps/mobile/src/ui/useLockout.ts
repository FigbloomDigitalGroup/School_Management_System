import { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { secondsUntil } from "./lockout";

/**
 * A lock-out countdown for a screen that asks for a code or a password: `lock(seconds)` starts it (from
 * `lockoutSecondsFrom(error)`), `secondsLeft` ticks down once a second, and `locked` is true until it ends. It keeps the
 * moment the lock ends, not a count, so it is right after the phone slept or the app was in the background. When the time
 * runs out it says so to a screen reader, because the button coming back on is otherwise silent.
 */
export function useLockout() {
  const [endsAt, setEndsAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (endsAt === null) return;
    const id = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= endsAt) {
        setEndsAt(null);
        AccessibilityInfo.announceForAccessibility("You can try again now.");
      }
    }, 1000);
    return () => clearInterval(id);
  }, [endsAt]);

  const lock = useCallback((seconds: number) => {
    const at = Date.now();
    setNow(at);
    setEndsAt(at + seconds * 1000);
  }, []);
  const clear = useCallback(() => setEndsAt(null), []);

  const secondsLeft = endsAt === null ? 0 : secondsUntil(endsAt, now);
  return { locked: secondsLeft > 0, secondsLeft, lock, clear };
}
