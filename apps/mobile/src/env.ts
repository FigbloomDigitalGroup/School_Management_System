/**
 * FIG-782 / FIG-1907: injected at bundle time from apps/mobile/.env via
 * react-native-dotenv (babel.config.js), not hardcoded. All keys are read via
 * `process.env.X` so react-native-dotenv inlines whichever keys `.env` defines
 * without failing an API-only build (`BACKEND=api`) when legacy Supabase keys
 * are omitted (`babel.config.js` has `allowUndefined: false` for `@env` imports).
 */
export const BACKEND: string | undefined = process.env.BACKEND;
export const API_URL: string | undefined = process.env.API_URL;

/** Client error reporting (src/lib/errorReporting.ts): the collector's address. Blank or missing = off. Needs a transport too (FIG-1886). */
export const ERROR_REPORTING_DSN: string | undefined = process.env.ERROR_REPORTING_DSN;

/** Legacy Supabase archive only (not required when BACKEND=api). */
export const SUPABASE_URL: string = process.env.SUPABASE_URL ?? "";
/** Legacy Supabase archive only (not required when BACKEND=api). */
export const SUPABASE_ANON_KEY: string = process.env.SUPABASE_ANON_KEY ?? "";
