import { createContext, useContext } from "react";

interface Calls {
  /** Rings someone and opens the call. */
  call: (profileId: string, video: boolean) => Promise<void>;
  /** A teacher going live (or rejoining their running class). */
  goLive: (input: { classId: string; subjectId: string | null; title: string; learnersMayPublish: boolean }) => Promise<void>;
  /** A learner, parent or teacher joining a running class. */
  joinClass: (liveClassId: string) => Promise<void>;
  /** Whether a room is open right now: a second call can't start on top of it. */
  busy: boolean;
}

const CallsCtx = createContext<Calls | null>(null);

/** Only valid under CallHost, which TenantRoutes mounts for every signed-in school user. */
export function useCalls(): Calls {
  const ctx = useContext(CallsCtx);
  if (!ctx) throw new Error("useCalls() must be used inside CallHost");
  return ctx;
}
