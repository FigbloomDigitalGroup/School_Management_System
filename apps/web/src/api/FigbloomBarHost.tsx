import { createElement, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  apiClient,
  apiFigbloomSwitchAccount,
  apiLogout,
  apiMe,
  forgetApiSchools,
  shouldHandleAccountMismatch,
  type ApiMe,
} from "@figbloom/shared";

type BarRole = "school_admin" | "teacher" | "staff" | "org_admin" | "super_admin";

const STAFF_BAR_ROLES: ReadonlySet<string> = new Set<BarRole>([
  "school_admin",
  "teacher",
  "staff",
  "org_admin",
  "super_admin",
]);

let cachedMeKey: string | null = null;
let cachedMePromise: Promise<ApiMe> | null = null;

function loadCachedMe(token: string, tenantKey: string): Promise<ApiMe> {
  const key = `${token}:${tenantKey}`;
  if (cachedMeKey === key && cachedMePromise) return cachedMePromise;
  cachedMeKey = key;
  cachedMePromise = apiMe().catch((err) => {
    if (cachedMeKey === key) cachedMePromise = null;
    throw err;
  });
  return cachedMePromise;
}

export async function performFigbloomPortalSignOut(portalUrl: string): Promise<void> {
  const res = await apiLogout();
  forgetApiSchools();
  const fallback = `${portalUrl.replace(/\/+$/, "")}/auth/figbloom/sign-out?return=${encodeURIComponent(`${window.location.origin}/auth/figbloom/signed-out`)}`;
  window.location.assign(res.figbloomSignOutUrl ?? fallback);
}

/**
 * Renders the Figbloom cross-product top bar (`<figbloom-bar>`) for signed-in staff and admins
 * when `FIGBLOOM_BAR=on`. Learners, guardians, and drivers never load the bar script.
 * Listeners are attached before injecting `bar.js` so no bar event can arrive unmounted.
 */
export function FigbloomBarHost({
  role,
  pageName,
}: {
  role: string;
  pageName: string;
}) {
  const loc = useLocation();
  const [me, setMe] = useState<ApiMe | null>(null);
  const eligibleRole = STAFF_BAR_ROLES.has(role);

  useEffect(() => {
    if (!eligibleRole) return;
    const session = apiClient().session();
    if (!session) return;
    let alive = true;
    const tenantKey = apiClient().activeTenant() ?? "none";
    void loadCachedMe(session.token, tenantKey)
      .then((res) => {
        if (alive) setMe(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [eligibleRole, loc.pathname]);

  const figbloom = me?.figbloom;
  const barOn = eligibleRole && figbloom?.barEnabled === true;
  const portalUrl = figbloom?.portalUrl ?? "https://erp.figbloom.org";
  const currentSub = figbloom?.userSub ?? null;
  const cognitoSignIn = figbloom?.cognitoSignIn === true;
  const autoSignIn = figbloom?.autoSignIn === true;
  const currentPath = `${loc.pathname}${loc.search}`;

  useEffect(() => {
    if (!barOn) return;

    const onMismatch = (ev: Event) => {
      const detail = (ev as CustomEvent<{ portalSub?: string; productSub?: string }>).detail ?? {};
      let storage: Storage | null = null;
      try {
        storage = window.sessionStorage;
      } catch {
        storage = null;
      }
      const handle = shouldHandleAccountMismatch({
        portalSub: detail.portalSub,
        productSub: detail.productSub,
        currentSub,
        cognitoSignIn,
        autoSignIn,
        storage,
      });
      if (!handle || !detail.portalSub) return;

      ev.preventDefault();
      void apiFigbloomSwitchAccount(detail.portalSub, currentPath)
        .then((res) => {
          if (res.action === "switch" && res.redirectUrl) {
            apiClient().store.clear();
            forgetApiSchools();
            window.location.assign(res.redirectUrl);
          }
        })
        .catch(() => undefined);
    };

    const onBarSignOut = () => {
      void performFigbloomPortalSignOut(portalUrl);
    };

    window.addEventListener("figbloom-bar-account-mismatch", onMismatch);
    window.addEventListener("figbloom-bar-sign-out", onBarSignOut);

    const scriptSrc = `${portalUrl.replace(/\/+$/, "")}/bar/v1/bar.js`;
    if (!document.querySelector('script[data-figbloom-bar-script="1"]')) {
      const script = document.createElement("script");
      script.src = scriptSrc;
      script.async = true;
      script.dataset.figbloomBarScript = "1";
      document.head.appendChild(script);
    }

    return () => {
      window.removeEventListener("figbloom-bar-account-mismatch", onMismatch);
      window.removeEventListener("figbloom-bar-sign-out", onBarSignOut);
    };
  }, [barOn, portalUrl, currentSub, cognitoSignIn, autoSignIn, currentPath]);

  if (!barOn) return null;

  return (
    <div className="min-h-[48px] shrink-0 border-b border-line bg-white">
      {createElement(
        "figbloom-bar",
        {
          product: "schools",
          "user-sub": currentSub ?? "",
          "user-email": me?.user?.email ?? "",
          company: figbloom?.platformTenantId ?? "",
          "page-name": pageName,
        },
        <div className="flex h-[48px] items-center justify-between px-4 text-small text-ink-muted">
          <a href={portalUrl} className="font-semibold text-forest hover:underline">
            Figbloom
          </a>
          <button
            type="button"
            onClick={() => void performFigbloomPortalSignOut(portalUrl)}
            className="text-small font-medium text-forest hover:underline"
          >
            Sign out
          </button>
        </div>,
      )}
    </div>
  );
}
