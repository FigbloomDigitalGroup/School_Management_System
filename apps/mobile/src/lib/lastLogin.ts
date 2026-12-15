import AsyncStorage from "@react-native-async-storage/async-storage";
import type { SchoolSearchResult } from "@figbloom/shared";

/**
 * Who last signed in on this phone, kept ONLY to fill in the sign-in screen after the session ended on its own (idle,
 * expired, refused by the server). The school and the login ID (or a school admin's e-mail) are not secrets: the
 * password and the token are never written here. Forgotten when the person signs out on purpose (signOut.ts).
 */
export const LAST_LOGIN_KEY = "figbloom.lastLogin.v1";

export type LastLogin =
  | { kind: "id"; school: SchoolSearchResult; loginId: string }
  | { kind: "email"; email: string };

const filled = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function isLastLogin(v: unknown): v is LastLogin {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return false;
  if (o.kind === "email") return filled(o.email);
  if (o.kind !== "id" || !filled(o.loginId)) return false;
  const s = o.school as Record<string, unknown> | null;
  return !!s && typeof s === "object" && filled(s.id) && filled(s.name) && filled(s.slug) && (s.county === null || typeof s.county === "string");
}

/** Only the fields below are written, whatever the caller passes: nothing like a password can slip in. */
export async function saveLastLogin(login: LastLogin): Promise<void> {
  const clean: LastLogin = login.kind === "email"
    ? { kind: "email", email: login.email.trim() }
    : { kind: "id", school: { id: login.school.id, name: login.school.name, slug: login.school.slug, county: login.school.county ?? null }, loginId: login.loginId.trim() };
  await AsyncStorage.setItem(LAST_LOGIN_KEY, JSON.stringify(clean));
}

/** Null when nothing is kept or it cannot be read. */
export async function readLastLogin(): Promise<LastLogin | null> {
  try {
    const raw = await AsyncStorage.getItem(LAST_LOGIN_KEY);
    const value: unknown = raw ? JSON.parse(raw) : null;
    return isLastLogin(value) ? value : null;
  } catch {
    return null;
  }
}

export async function forgetLastLogin(): Promise<void> {
  await AsyncStorage.removeItem(LAST_LOGIN_KEY);
}
