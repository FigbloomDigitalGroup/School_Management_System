/** Small pure helpers shared by the load-test seed and runner. Tested in util.test.ts. */

/**
 * The load test only ever talks to this machine. Anything but 127.0.0.1, localhost or ::1 is refused, with no override:
 * staging and production must never receive synthetic load from here.
 */
export function assertLoopback(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`Refusing "${url}": not a URL.`);
  }
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") {
    throw new Error(`Refusing to send load to "${host}": the load test only runs against 127.0.0.1 / localhost.`);
  }
}

/** A stable number in [0, 1) from a string (FNV-1a), so a re-run decides the same things. */
export function hash01(s: string): number {
  let h = 2166136261;
  for (const ch of s) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

/** Monday to Friday dates (YYYY-MM-DD) from `from` to `to`, both included. */
export function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let d = Date.parse(`${from}T00:00:00Z`); d <= end; d += 86_400_000) {
    const dow = new Date(d).getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(new Date(d).toISOString().slice(0, 10));
  }
  return out;
}
