import { Navigate, Route, Routes } from "react-router-dom";
import { ConfirmHost } from "../components/ui/Confirm";
import { ToastHost } from "../components/ui/Toast";
import { ApiAcceptInvite } from "./ApiAcceptInvite";
import { ApiFigbloomCallback } from "./ApiFigbloomCallback";
import { ApiFigbloomSignedOut } from "./ApiFigbloomSignedOut";
import { ApiSchool } from "./ApiHome";
import { ApiForgotPassword, ApiResetPassword } from "./ApiPasswordReset";
import { ApiSessionGuard } from "./ApiSessionGuard";
import { ApiSignIn } from "./ApiSignIn";
import { hrRoutes } from "./ApiHrRoutes";
import { orgRoutes } from "./ApiOrgRoutes";
import { platformRoutes } from "./ApiPlatformRoutes";
import { signupRoutes } from "./ApiSignupRoutes";

/**
 * The web app on the API (FIG-1890). It has only what runs on the API today (src/api/ApiConsole.tsx lists the admin pages),
 * and grows as each area is ported.
 */
export function ApiApp() {
  return (
    <ToastHost>
      <ConfirmHost />
      <ApiSessionGuard>
        <Routes>
          <Route path="/signin" element={<ApiSignIn />} />
          <Route path="/auth/figbloom/callback" element={<ApiFigbloomCallback />} />
          <Route path="/auth/figbloom/signed-out" element={<ApiFigbloomSignedOut />} />
          <Route path="/accept-invite" element={<ApiAcceptInvite />} />
          <Route path="/invite" element={<ApiAcceptInvite />} />
          {/* Account e-mails link here (apps/api resendNotifier.ts). */}
          <Route path="/forgot-password" element={<ApiForgotPassword />} />
          <Route path="/reset-password" element={<ApiResetPassword />} />
          <Route path="/s/:slug/*" element={<ApiSchool />} />
          {orgRoutes}
          {platformRoutes}
          {hrRoutes}
          {signupRoutes}
          <Route path="*" element={<Navigate to="/signin" replace />} />
        </Routes>
      </ApiSessionGuard>
    </ToastHost>
  );
}
