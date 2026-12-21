/**
 * Where the API is (FIG-1890). The apps talk to the API in apps/api and to nothing else: each build sets the address once at
 * start-up (apps/web/src/lib/client.ts, apps/mobile/src/lib/client.ts) and the shared API client reads it from here.
 */

export interface BackendConfig {
  /** Only "api" exists; the field stays so `initBackend({ kind: "api", apiUrl })` reads as it always did. */
  kind?: "api";
  /** The API's address with no trailing slash, e.g. https://api.example.com. */
  apiUrl?: string;
}

let url = "";

/** Normalises the API's address: trimmed, no trailing slashes, and only http(s). Throws on anything else. */
export function normaliseApiUrl(value: string | undefined | null): string {
  const raw = (value ?? "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error("The API address is not set (VITE_API_URL).");
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error(`The API address is not a valid URL: ${raw}`); }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`The API address must be http or https: ${raw}`);
  if (parsed.search || parsed.hash) throw new Error("The API address must not carry a query or fragment.");
  return raw;
}

export function initBackend(cfg: BackendConfig): void {
  url = normaliseApiUrl(cfg.apiUrl);
}

/** Forgets the address, so a stray API call fails loudly until `initBackend` runs again. For tests. */
export function resetBackend(): void {
  url = "";
}

/** The API's address. Throws until `initBackend` has run, so a stray call fails loudly instead of hitting the wrong place. */
export function apiBaseUrl(): string {
  if (!url) throw new Error("initBackend({ kind: \"api\" }) must run before the API is used.");
  return url;
}
