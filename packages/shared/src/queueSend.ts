import { sendQueuedApiWrite } from "./api/queueApi";
import { type QueuedWrite } from "./queue";

/**
 * Sends one queued write: to Supabase, or on an API build to the new API (api/queueApi.ts: each held write is a call with
 * its own idempotency key). The error says whether waiting can help (no answer, a server in trouble) or the server refused
 * the write, which the queue then sets aside instead of letting it block everything behind it.
 */
export async function sendQueuedWrite(w: QueuedWrite): Promise<void> {
  return sendQueuedApiWrite(w);
}
