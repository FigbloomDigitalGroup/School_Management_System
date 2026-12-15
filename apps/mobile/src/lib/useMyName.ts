import { useEffect, useState } from "react";
import { currentUserId, fetchMyProfile } from "@figbloom/shared";

/** The signed-in user's full name, "" until it loads (or if it can't): a starting point for forms that ask for it. */
export function useMyName(): string {
  const [name, setName] = useState("");
  useEffect(() => {
    let alive = true;
    (async () => {
      const userId = await currentUserId();
      if (!userId) return;
      // A profile that cannot be read (or is missing) throws here and lands in the catch below: the form starts empty either way.
      const profile = await fetchMyProfile(userId);
      if (alive) setName(profile.full_name);
    })().catch(() => { /* the form just starts empty */ });
    return () => { alive = false; };
  }, []);
  return name;
}
