import type { ReportEntry } from "./reportCatalog";

/**
 * Every report registered by a `reports-*.pages.tsx` file in api/pages (its exported `reportEntries`). Those files hold plain data next to the
 * lazy page registrations, so listing them here does not load the report screens.
 */
const files = import.meta.glob<{ reportEntries?: ReportEntry[] }>("../../api/pages/reports-*.pages.tsx", { eager: true });

export const allReportEntries: ReportEntry[] = Object.keys(files)
  .sort()
  .flatMap((file) => files[file]?.reportEntries ?? []);
