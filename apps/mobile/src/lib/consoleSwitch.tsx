import { createContext, useContext } from "react";
import type { ConsoleId } from "@figbloom/shared";

/**
 * Which of the consoles a person holds is on screen (FIG-1904): a teacher's own, other staff's, the school's admin console, an
 * organization's or the platform's. What a person holds is consolesFor's answer (packages/shared consoles.ts).
 */
export type Console = ConsoleId;

interface ConsoleSwitchValue {
  current: Console;
  /** Every console this person holds, in the order they are offered. */
  consoles: readonly Console[];
  /** More than one: a teacher or other staff member who holds admin areas. Everyone else has the one console they were given. */
  canSwitch: boolean;
  switchTo: (to: Console) => void;
}

const Ctx = createContext<ConsoleSwitchValue>({ current: "own", consoles: ["own"], canSwitch: false, switchTo: () => {} });

/** Provided by App.tsx, which decides what is on screen. Without a provider (a screen under test) nothing can switch. */
export const ConsoleSwitchProvider = Ctx.Provider;

export const useConsoleSwitch = (): ConsoleSwitchValue => useContext(Ctx);
