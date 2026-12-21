import { initBackend, setApiTokenStore } from "@figbloom/shared";
import { createWebTokenStore } from "./apiTokenStore";

/**
 * The web app talks to the API (apps/api) at VITE_API_URL; when that is not set, at the address the page itself is served from.
 * Imported once by main.tsx, before the first screen renders.
 */
const apiUrl =
  import.meta.env.VITE_API_URL?.trim() ||
  (typeof window !== "undefined" ? window.location.origin : "http://localhost:3000");
initBackend({ kind: "api", apiUrl });
setApiTokenStore(createWebTokenStore());
