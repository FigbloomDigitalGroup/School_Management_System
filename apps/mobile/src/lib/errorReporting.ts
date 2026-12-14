import { configureErrorReporting, reportError, type ErrorReportTransport } from "@figbloom/shared";
import { ERROR_REPORTING_DSN } from "../env";

/**
 * Phone side of client error reporting (rules and shared core: packages/shared/src/errorReporting.ts, decision note:
 * docs/GOOGLE-KEYS-AND-ERROR-REPORTING.md). Off unless the build's .env sets ERROR_REPORTING_DSN and a transport is passed in.
 * No transport exists yet (FIG-1886 has not chosen the vendor), so today this changes nothing in any build.
 *
 * Not covered here, on purpose: native crashes (only a vendor SDK sees those), unhandled promise rejections (the engine's
 * tracker is set up by React Native and could not be tried on a device for this change), the screen name and the role kind.
 */

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;
interface GlobalErrorUtils {
  getGlobalHandler(): GlobalHandler;
  setGlobalHandler(handler: GlobalHandler): void;
}

/**
 * Puts the reporter in front of React Native's global handler: it reports, then calls the handler that was there (the red
 * screen in development, the crash in a release build), so behaviour is unchanged. Returns false if there is no ErrorUtils.
 */
export function installPhoneErrorHandler(utils: GlobalErrorUtils | null = (globalThis as { ErrorUtils?: GlobalErrorUtils }).ErrorUtils ?? null): boolean {
  if (!utils) return false;
  const previous = utils.getGlobalHandler();
  utils.setGlobalHandler((error, isFatal) => {
    try {
      reportError(error, { source: "native" });
    } finally {
      previous(error, isFatal);
    }
  });
  return true;
}

/** Called once at startup (index.js). Returns whether reporting is on. */
export function startPhoneErrorReporting(transport?: ErrorReportTransport): boolean {
  const on = configureErrorReporting({ dsn: ERROR_REPORTING_DSN, app: "phone", transport });
  if (on) installPhoneErrorHandler();
  return on;
}
