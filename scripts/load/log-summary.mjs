#!/usr/bin/env node
/**
 * Per-route server-side durations from the API's own request log (the `duration_ms` field of each "request" line), so a slow
 * route can be told apart from a slow client. Reads test-results/load/api.log by default.
 *
 *   node scripts/load/log-summary.mjs [--file test-results/load/api.log] [--from 2026-12-04T18:10:00Z] [--to ...] [--top 25]
 */
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const file = flag("file", "test-results/load/api.log");
const from = flag("from") ? Date.parse(flag("from")) : -Infinity;
const to = flag("to") ? Date.parse(flag("to")) : Infinity;
const top = Number(flag("top", "25"));

const byRoute = new Map();
for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
  if (!line.includes('"msg":"request"')) continue;
  let r;
  try { r = JSON.parse(line); } catch { continue; }
  const at = Date.parse(r.time);
  if (at < from || at > to || typeof r.duration_ms !== "number") continue;
  const key = `${r.method} ${r.route}`;
  const e = byRoute.get(key) ?? { ms: [], statuses: {} };
  e.ms.push(r.duration_ms);
  e.statuses[r.status] = (e.statuses[r.status] ?? 0) + 1;
  byRoute.set(key, e);
}
const pct = (s, p) => s[Math.min(s.length, Math.max(1, Math.ceil((p / 100) * s.length))) - 1];
const rows = [...byRoute.entries()].map(([route, e]) => {
  const s = [...e.ms].sort((a, b) => a - b);
  return { route, n: s.length, total: s.reduce((a, b) => a + b, 0), p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s[s.length - 1], statuses: e.statuses };
}).sort((a, b) => b.total - a.total);
console.log("route (sorted by total server time)".padEnd(64), "n".padStart(6), "p50".padStart(6), "p95".padStart(6), "p99".padStart(6), "max".padStart(6), "total s".padStart(8));
for (const r of rows.slice(0, top)) {
  console.log(r.route.slice(0, 63).padEnd(64), String(r.n).padStart(6), String(r.p50).padStart(6), String(r.p95).padStart(6), String(r.p99).padStart(6), String(r.max).padStart(6), (r.total / 1000).toFixed(1).padStart(8), JSON.stringify(r.statuses));
}
