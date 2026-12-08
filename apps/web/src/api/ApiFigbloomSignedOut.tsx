import { Link } from "react-router-dom";
import { AuthLayout, type Scene } from "../components/AuthLayout";

const WELCOME: Scene = {
  art: "/portals/welcome.webp",
  tint: "#E3F0E8",
  accent: "#17402A",
  accentDeep: "#123420",
  headline: "Signed out of Figbloom.",
  tagline: "You have been signed out of your Figbloom account on this browser.",
};

export function ApiFigbloomSignedOut() {
  return (
    <AuthLayout scene={WELCOME} subtitle="SIGNED OUT">
      <div className="animate-rise rounded-xl border border-line bg-white p-5">
        <h2 className="text-[20px] font-semibold tracking-tight">Signed out</h2>
        <p className="mt-1 text-body text-ink-muted">
          Your Schools and Figbloom sessions have ended.
        </p>
        <p className="mt-4 text-body">
          <Link to="/signin" className="font-medium text-forest hover:underline">
            Sign in again
          </Link>
        </p>
      </div>
    </AuthLayout>
  );
}
