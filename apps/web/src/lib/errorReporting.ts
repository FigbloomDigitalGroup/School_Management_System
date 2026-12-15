import { reportError } from "@figbloom/shared";

/**
 * Web side of client error reporting (rules and shared core: packages/shared/src/errorReporting.ts, decision note:
 * docs/GOOGLE-KEYS-AND-ERROR-REPORTING.md): the browser handlers. The startup call that reads the build settings is in
 * startErrorReporting.ts, kept apart so this file has no `import.meta.env` and its tests type-check.
 */

const EXTENSION_FILE = /^(chrome|moz|safari|safari-web)-extension:/;
// "Script error." is a cross-origin script's error with the details hidden by the browser: nothing to act on.
const BENIGN_MESSAGE = /ResizeObserver loop|^Script error\.?$/;

/** Errors outside React rendering: a throw in an event handler or timer, and a promise nobody caught. */
export function installBrowserErrorHandlers(target: Pick<Window, "addEventListener">): void {
  target.addEventListener("error", (event: ErrorEvent) => {
    if (EXTENSION_FILE.test(event.filename ?? "")) return;
    if (BENIGN_MESSAGE.test(event.message ?? "")) return;
    reportError(event.error ?? event.message ?? "unknown error", { source: "window" });
  });
  target.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    reportError(event.reason, { source: "promise" });
  });
}
