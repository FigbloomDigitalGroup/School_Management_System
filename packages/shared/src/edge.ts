import { NotOnApiError } from "./capabilities";

/** A failed edge-function call, carrying the HTTP status when there was one (undefined: never reached the function, or timed out). */
export class EdgeError extends Error {
  /** `code`: the function's own machine-readable reason, when it sent one (resolve-login-id's "school_suspended"). */
  /** `details`: the function's whole JSON answer, for refusals that carry more than a sentence (my-hr's leave_rules problems). */
  constructor(message: string, readonly status?: number, readonly cancelled = false, readonly code?: string, readonly details?: unknown) {
    super(message);
    this.name = "EdgeError";
  }
}

export interface InvokeOptions {
  /** Give up after this long (AbortController + setTimeout: the mobile apps' JS engine has no AbortSignal.timeout). */
  timeoutMs: number;
  /** Lets the caller give up early (a Stop button); the call then throws an EdgeError with `cancelled` set. */
  signal?: AbortSignal;
}

/**
 * Calls an edge function and returns its JSON, or throws an EdgeError that
 * says what went wrong in the function's own words: every function answers
 * `{ error: "<a sentence a person can read>" }` on a refusal, and supabase-js
 * hides that behind a generic "non-2xx" message unless the response body is
 * read from `error.context`.
 */
export async function invokeEdge<T>(fn: string, body: Record<string, unknown>, { timeoutMs, signal }: InvokeOptions): Promise<T> {
  throw new NotOnApiError(`Edge function "${fn}"`);
}
