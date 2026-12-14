import { useEffect, useState } from "react";
import { fetchMpesaPromptAvailable, mpesaPromptState, onApi } from "@figbloom/shared";

/**
 * Whether this school can send its families an M-Pesa prompt, for the "Pay with M-Pesa" button and the pay dialog.
 *
 * `backendOffers` is the capability (`parentCapabilities().mpesaPrompt` or the student's). On Supabase that is the whole answer and it is right on the
 * first render. On the API build the school's own connection decides (it has to have connected its own paybill and tested it), which is read once per
 * school: until it arrives the family sees "How to pay" and `known` is false, so a screen can hold back from opening the pay dialog. A read that fails
 * counts as "not offered": nobody is invited to pay by a prompt that may not work, and the school's own paybill is shown instead.
 */
export function useMpesaPrompt(tenantId: string, backendOffers: boolean): { offered: boolean; known: boolean } {
  const [answer, setAnswer] = useState<{ tenantId: string; offered: boolean } | null>(null);
  const ask = backendOffers && onApi();

  useEffect(() => {
    if (!ask) return;
    let alive = true;
    fetchMpesaPromptAvailable(tenantId, backendOffers)
      .then((offered) => { if (alive) setAnswer({ tenantId, offered }); })
      .catch(() => { if (alive) setAnswer({ tenantId, offered: false }); });
    return () => { alive = false; };
  }, [tenantId, backendOffers, ask]);

  // an answer is for the school it was asked about: another school's must never decide this one's button
  return mpesaPromptState(backendOffers, answer && answer.tenantId === tenantId ? answer.offered : null);
}
