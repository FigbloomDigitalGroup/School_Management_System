import { useEffect, useSyncExternalStore } from "react";
import { Modal } from "react-native";
import { MfaChallenge } from "../screens/auth/MfaChallenge";
import { answerStepUp, currentStepUp, registerStepUpHost, subscribeStepUp } from "../lib/stepUp";
import { ReauthSheet } from "../ui/ReauthSheet";

/**
 * Draws the step-up prompts of an API build over whatever screen the person is on (see lib/stepUp.ts): "Confirm your password"
 * when the API refused a call with `reauth_required`, and the two-step code screen when it refused one with `mfa_required`.
 * Answering resolves the shared client's handler, which then sends the refused call again once; cancelling leaves that call
 * failing with the API's own message, and the screen it came from says so.
 *
 * Mount it once, inside the signed-in app. It draws nothing until a prompt is asked for, so on the Supabase build it never shows.
 */
export function StepUpHost() {
  useEffect(() => registerStepUpHost(), []);
  const kind = useSyncExternalStore(subscribeStepUp, currentStepUp);

  return (
    <>
      <ReauthSheet visible={kind === "reauth"} onConfirmed={() => answerStepUp(true)} onCancel={() => answerStepUp(false)} />
      {kind === "mfa" && (
        <Modal visible animationType="slide" onRequestClose={() => answerStepUp(false)}>
          <MfaChallenge onDone={() => answerStepUp(true)} onCancel={() => answerStepUp(false)} cancelLabel="Cancel" />
        </Modal>
      )}
    </>
  );
}
