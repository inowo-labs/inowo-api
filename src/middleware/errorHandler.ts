import { NextFunction, Request, Response } from "express";
import {
  ContractError,
  ContractErrorCode,
  RpcTimeoutError,
  RpcUnavailableError,
} from "../lib/errors";

const NOT_FOUND_MESSAGES: Record<number, string> = {
  [ContractErrorCode.EventNotFound]: "event not found",
  [ContractErrorCode.TicketNotFound]: "ticket not found",
  [ContractErrorCode.PayoutNotFound]: "payout not found",
  [ContractErrorCode.BudgetLineNotFound]: "budget line not found",
};

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  // Ties an error's log line back to the same request ID the client received
  // in X-Request-Id, so a reported response maps straight to its logs.
  const requestId = (res.locals as { requestId?: string }).requestId;
  const suffix = requestId ? ` req=${requestId}` : "";
  const log = (message: string) => console.error(`${message}${suffix}`);

  if (err instanceof ContractError) {
    const notFound = NOT_FOUND_MESSAGES[err.code];
    if (notFound) {
      res.status(404).json({ error: notFound, code: err.code });
      return;
    }
    res.status(400).json({ error: err.message, code: err.code });
    return;
  }

  if (err instanceof RpcTimeoutError) {
    log(err.message);
    res.status(504).json({ error: "upstream RPC timed out" });
    return;
  }

  if (err instanceof RpcUnavailableError) {
    log(err.message);
    res.status(502).json({ error: "upstream RPC unavailable" });
    return;
  }

  // Unexpected failures can carry RPC diagnostics; log them, never return them.
  log(err instanceof Error ? (err.stack ?? err.message) : String(err));
  res.status(500).json({ error: "internal server error" });
}
