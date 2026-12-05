/** Pure measurement helpers for the load runner. Tested in stats.test.ts. */

export interface Summary {
  count: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/** Nearest-rank percentile of an ASCENDING array (p in 0..100). Empty array gives NaN. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1]!;
}

export function summarise(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: sorted[0] ?? NaN,
    mean: sorted.length ? sum / sorted.length : NaN,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? NaN,
  };
}

export interface Sample {
  route: string;
  status: number; // 0 = no response (connection error or timeout)
  ms: number;
  at: number; // ms since the run started
}

/** Collects request samples and "page" samples (a group of requests a person waits for as one screen). */
export class Recorder {
  readonly requests: Sample[] = [];
  readonly pages: Sample[] = [];
  request(s: Sample): void {
    this.requests.push(s);
  }
  page(s: Sample): void {
    this.pages.push(s);
  }
}

export interface Group {
  key: string;
  summary: Summary;
  statuses: Record<string, number>;
  errors: number; // status 0 or >= 400
}

const isError = (status: number) => status === 0 || status >= 400;

export function groupBy(samples: readonly Sample[], key: (s: Sample) => string): Group[] {
  const map = new Map<string, Sample[]>();
  for (const s of samples) {
    const k = key(s);
    const arr = map.get(k);
    if (arr) arr.push(s);
    else map.set(k, [s]);
  }
  return [...map.entries()]
    .map(([k, list]) => {
      const statuses: Record<string, number> = {};
      for (const s of list) statuses[String(s.status)] = (statuses[String(s.status)] ?? 0) + 1;
      return { key: k, summary: summarise(list.map((s) => s.ms)), statuses, errors: list.filter((s) => isError(s.status)).length };
    })
    .sort((a, b) => b.summary.count - a.summary.count);
}

/** Overall error rate, 0..1, of samples that are errors (status 0 or >= 400). */
export function errorRate(samples: readonly Sample[]): number {
  return samples.length ? samples.filter((s) => isError(s.status)).length / samples.length : 0;
}

/**
 * Start offsets (ms) for `n` sessions spread over `windowMs`: evenly spaced, each jittered inside its own slot, so the
 * arrival rate is steady (n / window) but not lock-step. `rand` is injectable for tests.
 */
export function arrivalOffsets(n: number, windowMs: number, rand: () => number = Math.random): number[] {
  if (n <= 0) return [];
  const slot = windowMs / n;
  return Array.from({ length: n }, (_, i) => Math.round(i * slot + rand() * slot));
}

/** Splits `total` over weights (largest-remainder), e.g. a scenario mix. The parts always add up to `total`. */
export function splitByWeight(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (w / sum) * total);
  const base = exact.map(Math.floor);
  let left = total - base.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, frac: e - Math.floor(e) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (left <= 0) break;
    base[i]! += 1;
    left -= 1;
  }
  return base;
}

/** "2-6" -> [2, 6]; "3" -> [3, 3]. Seconds. */
export function parseRange(text: string): [number, number] {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:-\s*(\d+(?:\.\d+)?))?\s*$/.exec(text);
  if (!m) throw new Error(`Bad range "${text}" (use "3" or "2-6").`);
  const lo = Number(m[1]);
  const hi = m[2] === undefined ? lo : Number(m[2]);
  if (hi < lo) throw new Error(`Bad range "${text}": the second number is smaller.`);
  return [lo, hi];
}

/** Requests per second over the span between the first sample's start and the last sample's end. */
export function throughput(samples: readonly Sample[]): number {
  if (samples.length === 0) return 0;
  let first = Infinity;
  let last = 0;
  for (const s of samples) {
    first = Math.min(first, s.at);
    last = Math.max(last, s.at + s.ms);
  }
  const seconds = (last - first) / 1000;
  return seconds > 0 ? samples.length / seconds : samples.length;
}
