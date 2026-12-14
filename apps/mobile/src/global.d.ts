declare module "@env" {
  export const SUPABASE_URL: string;
  export const SUPABASE_ANON_KEY: string;
}

// Optional build settings (src/env.ts). react-native-dotenv replaces `process.env.*` with the values in .env while
// bundling (and leaves omitted keys undefined so API-only builds need zero Supabase env vars).
declare const process: { env: { BACKEND?: string; API_URL?: string; ERROR_REPORTING_DSN?: string; SUPABASE_URL?: string; SUPABASE_ANON_KEY?: string } };
