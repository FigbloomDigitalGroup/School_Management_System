interface ImportMetaEnv {
  /** Which backend this build talks to: defaults to "api" (apps/api); set "supabase" only for the legacy read-only archive. */
  readonly VITE_BACKEND?: string;
  /** The new API's address, e.g. https://sms-api.figbloom.org. Defaults to window.location.origin if omitted. */
  readonly VITE_API_URL?: string;
  /** Legacy Supabase archive only (not required for normal API operations). */
  readonly VITE_SUPABASE_URL?: string;
  /** Legacy Supabase archive only (not required for normal API operations). */
  readonly VITE_SUPABASE_ANON_KEY?: string;
  readonly VITE_APP_NAME?: string;
  readonly VITE_GOOGLE_MAPS_API_KEY?: string;
  /** Largest upload in MB the hosted project accepts (Dashboard -> Storage -> Settings). Default 50. */
  readonly VITE_MAX_UPLOAD_MB?: string;
  /** Google Drive for Bloom (lib/googleDrive.ts): all three, or Drive stays hidden. */
  readonly VITE_GOOGLE_OAUTH_CLIENT_ID?: string;
  readonly VITE_GOOGLE_PICKER_API_KEY?: string;
  readonly VITE_GOOGLE_CLOUD_PROJECT_NUMBER?: string;
  /** Set by Vite: true under `vite` dev, false in `vite build`. */
  readonly DEV: boolean;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
  /** Vite's file glob import, eager form only (used by src/api/pages/index.ts to pick up each area's page file). */
  glob<T = unknown>(pattern: string | string[], options: { eager: true }): Record<string, T>;
}

/** A file Vite copies into the build, imported as its URL (`import url from "./font.ttf?url"`). */
declare module "*?url" {
  const url: string;
  export default url;
}
