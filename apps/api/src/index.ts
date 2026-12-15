import { loadConfig, loadDotEnvForLocal } from "./config.js";
import { createPool, runtimePoolOptions } from "./db/pool.js";
import { acquireClient } from "./db/tenantTransaction.js";
import { assertRuntimeRole } from "./db/roleAssert.js";
import { startServer } from "./server.js";
import { describeError, logError, logInfo, logWarn } from "./log.js";
import { setAccountNotifier } from "./modules/account/notifier.js";
import { resendNotifierFromEnv } from "./modules/account/resendNotifier.js";
import { sesNotifierFromEnv } from "./modules/account/sesNotifier.js";
import { myHrSetup } from "./modules/hr/myHr.js";
import { handoffSetup } from "./modules/hr/handoff.js";
import { hrLeaveSetup } from "./modules/hr/hrLeave.js";

async function main(): Promise<void> {
  loadDotEnvForLocal();
  const config = loadConfig();
  // Account e-mail (invitations, password resets). Prefer AWS SES from a verified figbloom.org address;
  // fall back to Resend only when explicitly configured, else not_configured (issuer gets one-time links).
  const sesNotifier = sesNotifierFromEnv(process.env, config.appEnv);
  const resendNotifier = sesNotifier ? null : resendNotifierFromEnv(process.env, config.appEnv);
  const notifier = sesNotifier ?? resendNotifier;
  if (notifier) setAccountNotifier(notifier);
  logInfo("account_email", { outcome: sesNotifier ? "ses" : resendNotifier ? "resend" : "not_configured" });
  // My HR (docs/MY-HR.md): off unless MY_HR_ENABLED=true and every setting is there. Setting names only, never values.
  const myHr = myHrSetup(config);
  if (myHr.state === "incomplete") logWarn("my_hr", { outcome: "incomplete", reason: `missing ${myHr.missing.join(", ")}` });
  else logInfo("my_hr", { outcome: myHr.state });
  // HR & Payroll hand-off (docs/HR-HANDOFF.md, H1): off unless PLATFORM_HANDOFF_ENABLED=true and the platform settings are set.
  const handoff = handoffSetup(config);
  if (handoff.state === "incomplete") logWarn("hr_handoff", { outcome: "incomplete", reason: `missing ${handoff.missing.join(", ")}` });
  else logInfo("hr_handoff", { outcome: handoff.state });
  // Leave to approve (docs/HR-HANDOFF.md, L1): off unless HR_LEAVE_ENABLED=true and the platform and HR settings are set.
  const hrLeave = hrLeaveSetup(config);
  if (hrLeave.state === "incomplete") logWarn("hr_leave", { outcome: "incomplete", reason: `missing ${hrLeave.missing.join(", ")}` });
  else logInfo("hr_leave", { outcome: hrLeave.state });
  const pool = createPool(runtimePoolOptions(config));
  try {
    const client = await acquireClient(pool, config.poolAcquireTimeoutMs);
    try {
      await assertRuntimeRole(client, { expectedRole: config.runtimeRole });
    } finally {
      client.release();
    }
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }

  const server = await startServer(config, pool);
  logInfo("listening", { outcome: "ready" });

  const stop = (reason: string) => {
    void server.shutdown(reason).then((code) => process.exit(code));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  // An unhandled failure leaves the process in an unknown state: stop serving and exit non-zero.
  const fatal = (kind: string, err: unknown) => {
    logError(kind, describeError(err));
    void server.shutdown(kind).then(() => process.exit(1));
  };
  process.on("unhandledRejection", (err) => fatal("unhandledRejection", err));
  process.on("uncaughtException", (err) => fatal("uncaughtException", err));
}

main().catch((err) => {
  // Our own configuration and role-assertion errors name the violated property, never a value.
  // Anything else (a driver error) is reported by class and SQLSTATE only.
  const safe = err instanceof Error && /^(Invalid (API|migrate) config|Unsafe runtime role)/.test(err.message);
  logError("startup_failed", { ...(safe ? { reason: (err as Error).message } : {}), ...describeError(err) });
  process.exitCode = 1;
});
