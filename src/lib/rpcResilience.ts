import { logger } from "./logger";
import { RpcTimeoutError, RpcUnavailableError } from "./errors";

/**
 * Warns when an RPC simulation took at least `thresholdMs`, even when it
 * eventually succeeded — a slow-but-successful call is an early sign of RPC
 * degradation that nothing else surfaces.
 */
export function warnIfSlowRpcCall(
  funcName: string,
  startedAtMs: number,
  thresholdMs: number
): void {
  const elapsedMs = Date.now() - startedAtMs;
  if (elapsedMs >= thresholdMs) {
    logger.warn(`slow RPC simulation ${funcName} — ${elapsedMs}ms (threshold ${thresholdMs}ms)`);
  }
}

/**
 * Runs the primary RPC attempt and, only when it fails with a retryable
 * transport error (timeout or unavailability), retries the same call once
 * against the fallback endpoint. Anything else — contract errors in
 * particular — propagates untouched, and with no fallback configured this
 * behaves exactly like the bare primary call.
 */
export async function withRpcFallback<T>(
  primary: () => Promise<T>,
  fallback: (() => Promise<T>) | undefined
): Promise<T> {
  try {
    return await primary();
  } catch (err) {
    if (
      fallback !== undefined &&
      (err instanceof RpcTimeoutError || err instanceof RpcUnavailableError)
    ) {
      return await fallback();
    }
    throw err;
  }
}
