// Types for the tests and the stack only: the Lambda runs index.mjs, and this file is left out of its package (lib/monitoring.ts).
export function certDaysLeft(
  host: string,
  deps?: { connect?: (...args: never[]) => unknown; now?: () => number },
): Promise<number | undefined>;
export function makeHandler(deps?: Record<string, unknown>): (event: unknown, context: unknown, env?: Record<string, string | undefined>) => Promise<unknown>;
export const handler: (event: unknown, context: unknown, env?: Record<string, string | undefined>) => Promise<unknown>;
