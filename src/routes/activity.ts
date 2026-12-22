import { Router, Request, Response } from "express";
import { FEED_EVENT_TYPES, type FeedEventType } from "../indexer/store";
import { getIndexerDb } from "../lib/indexerDb";
import { parsePagination } from "../lib/pagination";
import { isU32 } from "../middleware/validateEventId";

const router = Router();

type TypeFilter = { ok: true; types: FeedEventType[] } | { ok: false; error: string };

/**
 * `?type=sponsored` or `?type=sponsored,funds_released` (also repeated:
 * `?type=sponsored&type=funds_released`). Absent means every type; an
 * unknown value is a 400 rather than an empty feed.
 */
function parseTypeFilter(raw: unknown): TypeFilter {
  const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const types: FeedEventType[] = [];
  for (const value of values) {
    for (const part of typeof value === "string" ? value.split(",") : [value]) {
      if (!(FEED_EVENT_TYPES as readonly unknown[]).includes(part)) {
        return {
          ok: false,
          error: `type must be one or more of: ${FEED_EVENT_TYPES.join(", ")}`,
        };
      }
      types.push(part as FeedEventType);
    }
  }
  return { ok: true, types };
}

// Platform-wide feed of what's happened across every event — events
// created, sponsorships, ticket sales, payouts, refunds, and ticket
// transfers — newest
// first, read from the indexer the same as /api/addresses/:address/activity.
router.get("/", async (req: Request, res: Response) => {
  const page = parsePagination(req.query);
  if (!page.ok) {
    res.status(400).json({ error: page.error });
    return;
  }
  const typeFilter = parseTypeFilter(req.query.type);
  if (!typeFilter.ok) {
    res.status(400).json({ error: typeFilter.error });
    return;
  }

  const rawEventId = req.query.event_id;
  if (rawEventId !== undefined && (typeof rawEventId !== "string" || !isU32(rawEventId))) {
    res.status(400).json({ error: "event_id must be a non-negative integer" });
    return;
  }

  const db = getIndexerDb();
  const { limit, offset } = page;
  const filter = {
    types: typeFilter.types,
    eventId: rawEventId === undefined ? undefined : Number(rawEventId),
  };
  const rows = db.listRecentActivity(limit, offset, filter).map((row) => ({
    type: row.type,
    event_id: row.eventId,
    address: row.address,
    ...(row.amount !== null ? { amount: row.amount } : {}),
    ...(row.ticketId !== null ? { ticket_id: row.ticketId } : {}),
    ledger: row.ledger,
    timestamp: row.ledgerClosedAt,
    tx_hash: row.txHash,
  }));

  res.json({ data: rows, total: db.countRecentActivity(filter), limit, offset });
});

export default router;
