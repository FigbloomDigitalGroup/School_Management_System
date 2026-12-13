// Types for the tests only (the image runs restoreCheck.mjs).
export function assertRestoreHost(restoreHost: string | undefined, sourceHost: string | undefined): string;
export interface Database { counts: Record<string, number>; migrations: { count: number; newest: string }; sizeMiB: number }
export interface Comparison { missing: string[]; extra: string[]; different: { table: string; source: number; restored: number }[]; problems: string[]; pass: boolean }
export function readDatabase(client: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }>; escapeIdentifier(name: string): string }): Promise<Database>;
export function compare(source: Database, restored: Database): Comparison;
export function report(source: Database, restored: Database, result: Comparison): string[];
export function restoreCheck(args: { sourceUrl: string; restoreUrl: string; log: (line: string) => void; connect?: (url: string) => unknown }): Promise<boolean>;
