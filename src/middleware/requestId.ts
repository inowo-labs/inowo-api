import { randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";

/**
 * Gives every request one ID, attaches it to `res.locals.requestId` for
 * everything else in the pipeline (log lines, error logs), and returns it to
 * the caller as an `X-Request-Id` response header, so a reported response can
 * be correlated to its log lines.
 */
export function requestId(_req: Request, res: Response, next: NextFunction): void {
  const id = randomUUID();
  res.locals.requestId = id;
  res.setHeader("X-Request-Id", id);
  next();
}
