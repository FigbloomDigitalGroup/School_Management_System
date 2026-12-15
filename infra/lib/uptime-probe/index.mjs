// The outside-in check that runs every minute (lib/monitoring.ts). It asks for the API's /readyz and the web app's front page the
// way a browser would (public DNS, TLS, the shared load balancer, CloudFront), looks at how long each certificate has left, and
// reads the database's backup state. Results leave as CloudWatch Embedded Metric Format lines in this function's own log group:
// CloudWatch turns them into metrics, so the function needs no permission to write metrics and holds no secret.
//
// Environment (set by the stack):
//   PROBE_SERVICE   the dimension value for every metric, e.g. "schools-api"
//   PROBE_TARGETS   JSON: [{ "name": "api", "url": "https://...", "expectStatus": 200, "expectType": "text/html" }]
//   PROBE_DB_ID     optional: the RDS instance whose newest restorable time and newest automated snapshot are reported
import tls from "node:tls";

const NAMESPACE = "Figbloom/Uptime";
const TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

async function check(target, { fetchFn, now }) {
  const started = now();
  try {
    const res = await fetchFn(target.url, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "user-agent": "figbloom-uptime-probe" },
    });
    const statusOk = res.status === (target.expectStatus ?? 200);
    const typeOk = !target.expectType || (res.headers.get("content-type") ?? "").includes(target.expectType);
    // Only the status line and headers matter: do not download the page every minute.
    await res.body?.cancel?.();
    return { up: statusOk && typeOk, status: res.status, ms: now() - started };
  } catch (err) {
    return { up: false, status: 0, ms: now() - started, error: err?.name ?? "Error" };
  }
}

/** Whole days until the certificate the server presents for `host` expires; undefined when it could not be read. */
export function certDaysLeft(host, { connect = tls.connect, now = Date.now } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const socket = connect({ host, port: 443, servername: host, timeout: 8000 }, () => {
      const cert = socket.getPeerCertificate();
      socket.destroy();
      const end = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
      finish(Number.isFinite(end) ? Math.floor((end - now()) / DAY_MS) : undefined);
    });
    socket.on("error", () => finish(undefined));
    socket.on("timeout", () => {
      socket.destroy();
      finish(undefined);
    });
  });
}

/** Minutes since the newest restorable time, and hours since the newest finished automated snapshot. */
async function defaultDatabaseInfo(dbId, now) {
  // Loaded here, not at the top: the Lambda runtime provides the SDK, and the unit tests do not need it.
  const { RDSClient, DescribeDBInstancesCommand, DescribeDBSnapshotsCommand } = await import("@aws-sdk/client-rds");
  const client = new RDSClient({});
  const instance = (await client.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: dbId }))).DBInstances?.[0];
  const snapshots = (await client.send(new DescribeDBSnapshotsCommand({ DBInstanceIdentifier: dbId, SnapshotType: "automated", MaxRecords: 100 })))
    .DBSnapshots;
  const restorable = instance?.LatestRestorableTime ? new Date(instance.LatestRestorableTime).getTime() : undefined;
  const times = (snapshots ?? []).filter((s) => s.Status === "available" && s.SnapshotCreateTime).map((s) => new Date(s.SnapshotCreateTime).getTime());
  const newest = times.length > 0 ? Math.max(...times) : undefined;
  return {
    restorableLagMinutes: restorable === undefined ? undefined : Math.max(0, Math.round((now() - restorable) / 60_000)),
    snapshotAgeHours: newest === undefined ? undefined : Math.max(0, Math.round(((now() - newest) / 3_600_000) * 10) / 10),
  };
}

function metricLine(now, service, target, metrics, extra = {}) {
  return {
    _aws: {
      Timestamp: now(),
      CloudWatchMetrics: [
        {
          Namespace: NAMESPACE,
          Dimensions: [["Service", "Target"]],
          Metrics: Object.keys(metrics).map((name) => ({ Name: name, Unit: name === "LatencyMs" ? "Milliseconds" : "None" })),
        },
      ],
    },
    Service: service,
    Target: target,
    ...metrics,
    ...extra,
  };
}

export function makeHandler(deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const days = deps.certDaysLeft ?? certDaysLeft;
  const databaseInfo = deps.databaseInfo ?? defaultDatabaseInfo;
  const emit = deps.emit ?? ((line) => console.log(JSON.stringify(line)));
  const pause = deps.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  return async function handler(_event, _context, env = process.env) {
    const service = env.PROBE_SERVICE ?? "service";
    const targets = JSON.parse(env.PROBE_TARGETS ?? "[]");
    const results = await Promise.all(
      targets.map(async (target) => {
        let result = await check(target, { fetchFn, now });
        if (!result.up) {
          // One more try a moment later, so a single dropped connection does not count as an outage.
          await pause(1000);
          result = await check(target, { fetchFn, now });
        }
        const host = new URL(target.url).hostname;
        const certDays = await days(host).catch(() => undefined);
        const metrics = { Up: result.up ? 1 : 0, LatencyMs: result.ms };
        if (certDays !== undefined) metrics.CertDaysLeft = certDays;
        emit(metricLine(now, service, target.name, metrics, { HttpStatus: result.status, ...(result.error ? { Error: result.error } : {}) }));
        return { name: target.name, ...result, certDays };
      }),
    );

    let database;
    if (env.PROBE_DB_ID) {
      try {
        database = await databaseInfo(env.PROBE_DB_ID, now);
        const metrics = {};
        if (database.restorableLagMinutes !== undefined) metrics.RestorableLagMinutes = database.restorableLagMinutes;
        if (database.snapshotAgeHours !== undefined) metrics.SnapshotAgeHours = database.snapshotAgeHours;
        if (Object.keys(metrics).length > 0) emit(metricLine(now, service, "database", metrics));
      } catch (err) {
        // No metric is written, so the backup alarms (which treat missing data as a breach) say so.
        emit({ level: "error", message: "database backup check failed", error: err?.name ?? "Error" });
      }
    }
    return { results, database };
  };
}

export const handler = makeHandler();
