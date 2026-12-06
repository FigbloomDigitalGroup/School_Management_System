/**
 * FIG-782: injected at bundle time from apps/mobile/.env via
 * react-native-dotenv (babel.config.js), not hardcoded. .env is gitignored —
 * copy .env.example and fill it in from the same Supabase project as the
 * web app's VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY.
 */
import { SUPABASE_URL as _SUPABASE_URL, SUPABASE_ANON_KEY as _SUPABASE_ANON_KEY } from "@env";

export const SUPABASE_URL = _SUPABASE_URL;
export const SUPABASE_ANON_KEY = _SUPABASE_ANON_KEY;

/**
 * FIG-1907: which backend this build talks to ("api" for the new API; anything else, or nothing, is Supabase) and the API's
 * address. OPTIONAL, so they are read as `process.env.X` and not imported from "@env": babel.config.js has
 * `allowUndefined: false`, which fails the whole bundle for an `@env` import the .env file does not define, and every existing
 * .env (and the release build's secret) has neither line. react-native-dotenv inlines `process.env.X` for each key the
 * .env file does define and leaves the rest undefined at run time.
 */
export const BACKEND: string | undefined = process.env.BACKEND;
export const API_URL: string | undefined = process.env.API_URL;
