declare module "@env" {
  export const SUPABASE_URL: string;
  export const SUPABASE_ANON_KEY: string;
}

// The two optional build settings (src/env.ts). react-native-dotenv replaces `process.env.BACKEND` and `process.env.API_URL`
// with the values in .env while bundling; this is only here so the reads type-check.
declare const process: { env: { BACKEND?: string; API_URL?: string } };
