import { type Tenant } from "@figbloom/shared";
import { type Tone } from "../../components/ui/Badge";

export const STATUS_TONE: Record<Tenant["status"], Tone> = {
  active: "ok", trial: "muted", onboarding: "info",
  overdue: "warn", suspended: "warn", setup_stalled: "warn",
};

export const STATUS_LABEL: Record<Tenant["status"], string> = {
  active: "Active", trial: "Trial", onboarding: "Onboarding",
  overdue: "Overdue", suspended: "Suspended", setup_stalled: "Setup stalled",
};
