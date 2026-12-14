import { configureErrorReporting, type ErrorReportTransport } from "@figbloom/shared";
import { installBrowserErrorHandlers } from "./errorReporting";

/**
 * Turns client error reporting on from the build's settings (packages/shared/src/errorReporting.ts has the rules). Off unless the
 * build sets VITE_ERROR_REPORTING_DSN and a transport is passed in. No transport exists yet (FIG-1886 has not chosen the vendor),
 * so today this changes nothing in any build.
 *
 * Called once at startup. Returns whether reporting is on.
 */
export function startErrorReporting(transport?: ErrorReportTransport): boolean {
  const on = configureErrorReporting({
    dsn: import.meta.env.VITE_ERROR_REPORTING_DSN,
    app: "web",
    release: import.meta.env.VITE_RELEASE,
    transport,
    getRoute: () => window.location.pathname,
  });
  if (on) installBrowserErrorHandlers(window);
  return on;
}
