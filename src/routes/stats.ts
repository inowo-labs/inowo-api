import { Router, Request, Response } from "express";
import { getIndexerDb } from "../lib/indexerDb";
import { simulateContractCall } from "../lib/stellar";

const router = Router();

// Platform-wide totals: how many events exist (straight from the contract,
// always correct) and how much has moved through them (summed from the
// indexer, which is the only place that's tracked in aggregate -- the
// contract itself only ever tracks this per event or per organizer).
router.get("/", async (_req: Request, res: Response) => {
  const [eventCount, totals] = await Promise.all([
    simulateContractCall("event_count"),
    Promise.resolve(getIndexerDb().platformTotals()),
  ]);

  res.json({
    total_events: Number(eventCount),
    total_sponsored: totals.totalSponsored,
    total_ticket_sales: totals.totalTicketSales,
    total_released: totals.totalReleased,
    total_refunded: totals.totalRefunded,
  });
});

export default router;
