import { apiClient } from "./client";
import type { ApiResponse } from "./client";

export type FigbloomAuthConfig = ApiResponse<"get", "/v1/auth/figbloom/config">;
export type FigbloomExchangeResponse = ApiResponse<"post", "/v1/auth/figbloom/exchange">;
export type FigbloomSwitchAccountResponse = ApiResponse<"post", "/v1/auth/figbloom/switch-account">;

const MISMATCH_STORAGE_KEY = "figbloom.bar.mismatch.last";
const MISMATCH_DEDUPE_MS = 10 * 60_000;

export function apiFigbloomConfig(): Promise<FigbloomAuthConfig> {
  return apiClient().get("/v1/auth/figbloom/config", { auth: false, tenantId: null });
}

export async function apiFigbloomExchange(code: string): Promise<FigbloomExchangeResponse> {
  const c = apiClient();
  const res = await c.post("/v1/auth/figbloom/exchange", {
    body: { code },
    auth: false,
    tenantId: null,
  });
  c.store.set({ token: res.token, expiresAt: res.expiresAt, userId: res.user.id });
  return res;
}

export function apiFigbloomSwitchAccount(
  portalSub: string,
  next?: string,
): Promise<FigbloomSwitchAccountResponse> {
  return apiClient().post("/v1/auth/figbloom/switch-account", {
    body: next !== undefined ? { portalSub, next } : { portalSub },
    tenantId: null,
  });
}

/**
 * True only when the query string carries a Figbloom portal marker (`?figbloom_company=<id>` or `?figbloom=1`).
 */
export function shouldAttemptFigbloomAutoSignIn(search: string): boolean {
  const params = new URLSearchParams(search.startsWith("?") ? search : `?${search}`);
  const company = params.get("figbloom_company");
  if (company && company.trim().length > 0) return true;
  return params.get("figbloom") === "1";
}

export function figbloomStartUrl(
  startUrl: string,
  opts: { next?: string | null; auto?: boolean } = {},
): string {
  const url = new URL(startUrl, "https://placeholder.local");
  if (opts.auto) url.searchParams.set("auto", "1");
  if (opts.next && opts.next.trim()) url.searchParams.set("next", opts.next.trim());
  if (/^https?:\/\//i.test(startUrl)) return url.toString();
  return `${url.pathname}${url.search}`;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function shouldHandleAccountMismatch(input: {
  portalSub: string | null | undefined;
  productSub: string | null | undefined;
  currentSub: string | null | undefined;
  cognitoSignIn: boolean;
  autoSignIn: boolean;
  storage?: StorageLike | null;
  nowMs?: number;
}): boolean {
  if (!input.cognitoSignIn || !input.autoSignIn) return false;
  const portalSub = input.portalSub?.trim() ?? "";
  const productSub = input.productSub?.trim() ?? "";
  const currentSub = input.currentSub?.trim() ?? "";
  if (!portalSub || !currentSub || productSub !== currentSub || portalSub === currentSub) {
    return false;
  }

  const pair = `${portalSub}|${productSub}`;
  const nowMs = input.nowMs ?? Date.now();
  if (input.storage) {
    try {
      const raw = input.storage.getItem(MISMATCH_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { pair?: unknown; at?: unknown };
        if (
          parsed.pair === pair &&
          typeof parsed.at === "number" &&
          nowMs - parsed.at >= 0 &&
          nowMs - parsed.at < MISMATCH_DEDUPE_MS
        ) {
          return false;
        }
      }
      input.storage.setItem(MISMATCH_STORAGE_KEY, JSON.stringify({ pair, at: nowMs }));
    } catch {
      // Blocked storage: allow once without persisting.
    }
  }
  return true;
}
