/**
 * What a person types or reads in the two-step screens, as plain functions with no React Native in them (so Vitest runs
 * them in Node). The numbers come from the server, apps/api/src/http/routes/auth.ts: a code from an authenticator app is
 * exactly six digits, and a recovery code is 6 to 64 characters (the ones the server hands out look like `a1b2c3-d4e5f6`).
 */

/** The length of a code from an authenticator app, the same limit the web uses. */
export const MFA_CODE_LENGTH = 6;
export const RECOVERY_CODE_MIN = 6;
export const RECOVERY_CODE_MAX = 64;

/**
 * Keeps the digits of whatever was typed or pasted, up to the code length. This is done here and not with the field's
 * native `maxLength`: the keyboard would cut a pasted "123 456" at six characters, spaces included, before this ran,
 * and the person would be left with "12345".
 */
export function digitsOnly(text: string, max = MFA_CODE_LENGTH): string {
  return text.replace(/\D/g, "").slice(0, max);
}

/** Whether the six digits are all there. */
export function isCompleteCode(code: string): boolean {
  return code.length === MFA_CODE_LENGTH;
}

/**
 * A recovery code as typed or pasted: no spaces (they have none, and a paste often brings a trailing one or a line break),
 * and no longer than the server takes. Letters are left as they are; the server compares the code exactly.
 */
export function cleanRecoveryCode(text: string): string {
  return text.replace(/\s+/g, "").slice(0, RECOVERY_CODE_MAX);
}

/** Whether enough of a recovery code is there to send. */
export function isRecoveryCodeReady(code: string): boolean {
  return code.length >= RECOVERY_CODE_MIN;
}

/** The setup key in groups of four, to read off a screen and type into an authenticator app: `JBSW Y3DP EHPK 3PXP`. */
export function groupSecret(secret: string): string {
  return secret.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}

/**
 * A key or code spelled for a screen reader, which would otherwise read `JBSWY3DP` as one odd word: every character on its
 * own, in groups of four with a pause between them, and a dash called a dash.
 */
export function spellOut(text: string, group = 4): string {
  const chars = text.replace(/\s+/g, "").split("").map((c) => (c === "-" ? "dash" : c));
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += group) groups.push(chars.slice(i, i + group).join(" "));
  return groups.join(", ");
}
