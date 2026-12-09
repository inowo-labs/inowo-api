import { Router, Request, Response } from "express";
import { getIndexerDb } from "../lib/indexerDb";
import { parsePagination } from "../lib/pagination";

const router = Router();

// Platform-wide feed of what's happened across every event — events
// created, sponsorships, ticket sales, payouts, and refunds — newest
// first, read from the indexer the same as /api/addresses/:address/activity.
router.get("/", async (req: Request, res: Response) => {
  const page = parsePagination(req.query);
  if (!page.ok) {
    res.status(400).json({ error: page.error });
    return;
  }

  const db = getIndexerDb();
  const { limit, offset } = page;
  const rows = db.listRecentActivity(limit, offset).map((row) => ({
    type: row.type,
    event_id: row.eventId,
    address: row.address,
    ...(row.amount !== null ? { amount: row.amount } : {}),
    ...(row.ticketId !== null ? { ticket_id: row.ticketId } : {}),
    ledger: row.ledger,
    timestamp: row.ledgerClosedAt,
    tx_hash: row.txHash,
  }));

  res.json({ data: rows, total: db.countRecentActivity(), limit, offset });
});

export default router;
