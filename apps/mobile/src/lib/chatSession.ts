import { useEffect, useState } from "react";
import { currentUserId, fetchSignInProfile } from "@figbloom/shared";

export interface ChatSession {
  profileId: string;
  tenantId: string;
}

/** Who is signed in and at which school, for the chat screens (null until it loads, or if there is no school). */
export function useChatSession(): ChatSession | null {
  const [session, setSession] = useState<ChatSession | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      const userId = await currentUserId();
      if (!userId) return;
      const profile = await fetchSignInProfile(userId);
      if (alive && profile?.tenant_id) setSession({ profileId: userId, tenantId: profile.tenant_id });
    })().catch(() => { /* the chat screens show their own loading state */ });
    return () => { alive = false; };
  }, []);
  return session;
}
