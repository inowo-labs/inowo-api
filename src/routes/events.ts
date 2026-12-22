import { Router, Request, Response } from "express";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import rateLimit from "express-rate-limit";
import { simulateContractCall } from "../lib/stellar";
import config from "../lib/config";
import { getIndexerDb } from "../lib/indexerDb";
import { idRange, parsePagination } from "../lib/pagination";
import { serializeBigInt, serializeBudgetLine, serializeEvent, serializePayout } from "../lib/serialize";
import { isU32, validateEventId } from "../middleware/validateEventId";
import { setEventCacheControl } from "../middleware/cacheControl";
import { sendImmutableJson } from "../middleware/etag";

// Express 5 forwards rejected promises from async handlers to errorHandler,
// which maps contract error codes to HTTP statuses.
const router = Router();

// Stricter limiter for GET /api/events — fans out N RPC simulations
const eventsListLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
});

const u32 = (value: string) => xdr.ScVal.scvU32(Number(value));
const u32Num = (value: number) => xdr.ScVal.scvU32(value);

// Mirrors MAX_SPONSORSHIP_PAGE in inowo-Contract/src/lib.rs — get_sponsorships
// never returns more than this many per call, however large `limit` is.
const MAX_SPONSORSHIP_PAGE = 50;

// Mirrors MAX_OWNER_TICKET_PAGE in inowo-Contract/src/lib.rs.
const MAX_OWNER_TICKET_PAGE = 50;

router.get("/count", async (_req: Request, res: Response) => {
  const count = await simulateContractCall("event_count");
  res.json({ count: Number(count) });
});

router.get("/", eventsListLimiter, async (req: Request, res: Response) => {
  const page = parsePagination(req.query);
  if (!page.ok) {
    res.status(400).json({ error: page.error });
    return;
  }

  const count = Number(await simulateContractCall("event_count"));
  if (!page.paginated && count > config.maxUnpaginatedEvents) {
    res.status(400).json({
      error: `Too many events (${count}) for an unpaginated response; pass ?limit= and ?offset= to paginate (max ${config.maxUnpaginatedEvents}).`,
    });
    return;
  }

  const { sort } = req.query;
  const sorted = sort === "date" || sort === "goal";

  // Event ids are sequential (0..count), so a plain page can fetch just its own
  // events. Sorting needs every event, so it fetches all and slices afterwards.
  const ids =
    page.paginated && !sorted ? idRange(count, page.offset, page.limit) : idRange(count);
  const events = await Promise.all(
    ids.map(async (id) => ({
      id,
      ...serializeEvent(await simulateContractCall("get_event", xdr.ScVal.scvU32(id))),
    }))
  );

  if (sort === "date") {
    events.sort((a, b) => a.date_unix - b.date_unix);
  } else if (sort === "goal") {
    events.sort((a, b) => Number(b.funding_goal) - Number(a.funding_goal));
  }

  if (
    events.length > 0 &&
    events.every((event) => event.status === "Ended" || event.status === "Cancelled")
  ) {
    setEventCacheControl(res, events[0].status);
  }

  if (!page.paginated) {
    res.json(events);
    return;
  }

  const data = sorted ? events.slice(page.offset, page.offset + page.limit) : events;
  res.json({ data, total: count, limit: page.limit, offset: page.offset });
});


router.get("/:id", validateEventId, async (req: Request, res: Response) => {
  const event = await simulateContractCall("get_event", u32(req.params.id as string));
  const serialized = serializeEvent(event);
  setEventCacheControl(res, serialized.status);
  res.json({ id: Number(req.params.id), ...serialized });
});

router.get("/:id/status", validateEventId, async (req: Request, res: Response) => {
  const event = await simulateContractCall("get_event", u32(req.params.id as string));
  const serialized = serializeEvent(event);
  setEventCacheControl(res, serialized.status);
  res.json({ event_id: Number(req.params.id), status: serialized.status });
});

router.get("/:id/organizer", validateEventId, async (req: Request, res: Response) => {
  const organizer = await simulateContractCall("get_organizer", u32(req.params.id as string));
  res.json({ event_id: Number(req.params.id), organizer: String(organizer) });
});

router.get("/:id/balance", validateEventId, async (req: Request, res: Response) => {
  const id = u32(req.params.id as string);
  const [rawEvent, released] = await Promise.all([
    simulateContractCall("get_event", id),
    simulateContractCall("total_released", id),
  ]);
  const event = serializeEvent(rawEvent);
  setEventCacheControl(res, event.status);
  res.json({
    event_id: Number(req.params.id),
    balance: event.balance,
    funding_goal: event.funding_goal,
    total_released: String(released),
  });
});

router.get("/:id/payouts", validateEventId, async (req: Request, res: Response) => {
  const id = u32(req.params.id as string);
  const [rawEvent, count] = await Promise.all([
    simulateContractCall("get_event", id),
    simulateContractCall("payout_count", id),
  ]);
  const payoutCount = Number(count);
  const event = serializeEvent(rawEvent);
  const payouts = await Promise.all(
    Array.from({ length: payoutCount }, async (_, payoutId) =>
      serializePayout(
        payoutId,
        await simulateContractCall("get_payout", id, xdr.ScVal.scvU32(payoutId))
      )
    )
  );
  setEventCacheControl(res, event.status);
  if (event.status === "Ended" || event.status === "Cancelled") {
    sendImmutableJson(req, res, payouts);
  } else {
    res.json(payouts);
  }
});

// Only the payouts a receipt has been attached to — the subset of /payouts a
// client wanting accountability actually needs, so it doesn't have to fetch
// every payout and filter client-side for a non-null receipt_hash.
router.get("/:id/receipts", validateEventId, async (req: Request, res: Response) => {
  const id = u32(req.params.id as string);
  const [rawEvent, count] = await Promise.all([
    simulateContractCall("get_event", id),
    simulateContractCall("payout_count", id),
  ]);
  const payoutCount = Number(count);
  const event = serializeEvent(rawEvent);
  const payouts = await Promise.all(
    Array.from({ length: payoutCount }, async (_, payoutId) =>
      serializePayout(
        payoutId,
        await simulateContractCall("get_payout", id, xdr.ScVal.scvU32(payoutId))
      )
    )
  );
  const body = payouts.filter((payout) => payout.receipt_hash !== null);
  setEventCacheControl(res, event.status);
  if (event.status === "Ended" || event.status === "Cancelled") {
    sendImmutableJson(req, res, body);
  } else {
    res.json(body);
  }
});

router.get("/:id/budget-lines", validateEventId, async (req: Request, res: Response) => {
  const id = u32(req.params.id as string);
  const [rawEvent, count] = await Promise.all([
    simulateContractCall("get_event", id),
    simulateContractCall("budget_line_count", id),
  ]);
  const lineCount = Number(count);
  const event = serializeEvent(rawEvent);
  const lines = await Promise.all(
    Array.from({ length: lineCount }, async (_, lineId) =>
      serializeBudgetLine(
        lineId,
        await simulateContractCall("get_budget_line", id, xdr.ScVal.scvU32(lineId))
      )
    )
  );
  // remove_budget_line zeroes a line's amount rather than deleting it, so its
  // id is never reused — that's a contract storage detail, not something a
  // client should need to know to tell a live line from a removed one.
  const body = lines.filter((line) => line.amount !== "0");
  setEventCacheControl(res, event.status);
  if (event.status === "Ended" || event.status === "Cancelled") {
    sendImmutableJson(req, res, body);
  } else {
    res.json(body);
  }
});

// The sum of every live budget line's amount — the same lines /budget-lines
// lists, so clients no longer have to fetch them all just to add them up.
router.get("/:id/budget-total", validateEventId, async (req: Request, res: Response) => {
  const id = u32(req.params.id as string);
  const [rawEvent, count] = await Promise.all([
    simulateContractCall("get_event", id),
    simulateContractCall("budget_line_count", id),
  ]);
  const lineCount = Number(count);
  const event = serializeEvent(rawEvent);
  const lines = await Promise.all(
    Array.from({ length: lineCount }, async (_, lineId) =>
      serializeBudgetLine(
        lineId,
        await simulateContractCall("get_budget_line", id, xdr.ScVal.scvU32(lineId))
      )
    )
  );
  // A removed line has its amount zeroed (see /budget-lines), so it is
  // skipped explicitly rather than relying on adding zero.
  const total = lines
    .filter((line) => line.amount !== "0")
    .reduce((sum, line) => sum + BigInt(line.amount), 0n);
  const body = { event_id: Number(req.params.id), budget_total: total.toString() };
  setEventCacheControl(res, event.status);
  if (event.status === "Ended" || event.status === "Cancelled") {
    sendImmutableJson(req, res, body);
  } else {
    res.json(body);
  }
});

router.get("/:id/refunds", validateEventId, async (req: Request, res: Response) => {
  const id = u32(req.params.id as string);
  // Refunds aren't on-chain queries — they only exist as indexed events — so
  // the existence check that would normally come from the contract call has
  // to be done explicitly here.
  const rawEvent = await simulateContractCall("get_event", id);
  setEventCacheControl(res, serializeEvent(rawEvent).status);

  const rows = getIndexerDb().listRefunds(Number(req.params.id));
  const totalRefunded = rows.reduce((sum, row) => sum + BigInt(row.amount), 0n);

  const body = {
    data: rows.map((row) => ({
      type: row.type,
      address: row.address,
      amount: row.amount,
      ...(row.type === "ticket" ? { ticket_id: row.ticketId } : {}),
      ledger: row.ledger,
      timestamp: row.ledgerClosedAt,
      tx_hash: row.txHash,
    })),
    total_refunded: totalRefunded.toString(),
  };
  const status = serializeEvent(rawEvent).status;
  setEventCacheControl(res, status);
  if (status === "Ended" || status === "Cancelled") {
    sendImmutableJson(req, res, body);
  } else {
    res.json(body);
  }
});

router.get("/:id/tiers", validateEventId, async (req: Request, res: Response) => {
  const tiers = await simulateContractCall("get_tiers", u32(req.params.id as string));
  res.json(serializeBigInt(tiers));
});

router.get(
  "/:id/tiers/remaining",
  validateEventId,
  async (req: Request, res: Response) => {
    const id = u32(req.params.id as string);
    const tiers = (await simulateContractCall("get_tiers", id)) as Array<{ supply_cap: number; tickets_sold: number }>;
    const remaining = tiers.map((tier, index) => ({
      event_id: Number(req.params.id),
      tier_index: index,
      remaining: tier.supply_cap - tier.tickets_sold,
    }));
    res.json(remaining);
  }
);

// The sum of `released` across every budget line — how much of the published
// budget has actually been paid out, without summing payouts client-side.
router.get(
  "/:id/budget-released-total",
  validateEventId,
  async (req: Request, res: Response) => {
    const id = u32(req.params.id as string);
    const [rawEvent, count] = await Promise.all([
      simulateContractCall("get_event", id),
      simulateContractCall("budget_line_count", id),
    ]);
    const lineCount = Number(count);
    const event = serializeEvent(rawEvent);
    const lines = await Promise.all(
      Array.from({ length: lineCount }, async (_, lineId) =>
        serializeBudgetLine(
          lineId,
          await simulateContractCall("get_budget_line", id, xdr.ScVal.scvU32(lineId))
        )
      )
    );
    const total = lines.reduce((sum, line) => sum + BigInt(line.released), 0n);
    const body = { event_id: Number(req.params.id), budget_released_total: total.toString() };
    setEventCacheControl(res, event.status);
    if (event.status === "Ended" || event.status === "Cancelled") {
      sendImmutableJson(req, res, body);
    } else {
      res.json(body);
    }
  }
);

router.get("/:id/sponsorships", validateEventId, async (req: Request, res: Response) => {
  // The contract's get_sponsorships now requires (start, limit) — it moved
  // from one growing list to one entry per contribution to stop a flood of
  // tiny sponsorships from blocking everyone else's (inowo-Contract#36).
  const page = parsePagination(req.query, {
    defaultLimit: MAX_SPONSORSHIP_PAGE,
    maxLimit: MAX_SPONSORSHIP_PAGE,
  });
  if (!page.ok) {
    res.status(400).json({ error: page.error });
    return;
  }

  const id = u32(req.params.id as string);
  const sponsorships = await simulateContractCall(
    "get_sponsorships",
    id,
    u32Num(page.offset),
    u32Num(page.limit)
  );

  if (!page.paginated) {
    // Matches today's response shape exactly, but only up to
    // MAX_SPONSORSHIP_PAGE sponsorships — an event with more than that needs
    // ?limit=&offset= to see the rest. True for every seeded event today.
    res.json(serializeBigInt(sponsorships));
    return;
  }

  const total = Number(await simulateContractCall("sponsor_count", id));
  res.json({
    data: serializeBigInt(sponsorships),
    total,
    limit: page.limit,
    offset: page.offset,
  });
});

router.get("/:id/ticket-count", validateEventId, async (req: Request, res: Response) => {
  const count = await simulateContractCall("ticket_count", u32(req.params.id as string));
  res.json({ event_id: Number(req.params.id), ticket_count: Number(count) });
});

router.get(
  "/:id/tickets/:ticketId",
  validateEventId,
  async (req: Request, res: Response) => {
    const ticketId = req.params.ticketId as string;
    if (!isU32(ticketId)) {
      res.status(400).json({ error: "ticket id must be a non-negative integer" });
      return;
    }
    const ticket = await simulateContractCall(
      "get_ticket",
      u32(req.params.id as string),
      u32(ticketId)
    );
    res.json(serializeBigInt(ticket));
  }
);

// Every transfer of one ticket, oldest first. The contract only knows the
// current owner, so the earlier hops come from the indexer's ticket_transferred
// rows. Same caching as /refunds: an ended or cancelled event is immutable.
router.get(
  "/:id/tickets/:ticketId/owner-history",
  validateEventId,
  async (req: Request, res: Response) => {
    const ticketId = req.params.ticketId as string;
    if (!isU32(ticketId)) {
      res.status(400).json({ error: "ticket id must be a non-negative integer" });
      return;
    }
    const eventId = Number(req.params.id);
    const rawEvent = await simulateContractCall("get_event", u32(req.params.id as string));
    const status = serializeEvent(rawEvent).status;

    const rows = getIndexerDb().listTicketTransfers(eventId, Number(ticketId));
    const body = {
      event_id: eventId,
      ticket_id: Number(ticketId),
      data: rows.map((row) => ({
        from: row.from,
        to: row.to,
        ledger: row.ledger,
        timestamp: row.ledgerClosedAt,
        tx_hash: row.txHash,
      })),
    };
    setEventCacheControl(res, status);
    if (status === "Ended" || status === "Cancelled") {
      sendImmutableJson(req, res, body);
    } else {
      res.json(body);
    }
  }
);

// Every ticket this address has ever bought or received by transfer for this
// event (a history, not a live "currently owned" list — see get_tickets_by_owner
// in the contract). Lets a client avoid scanning every ticket of every event
// to find what one wallet holds.
router.get("/:id/tickets", validateEventId, async (req: Request, res: Response) => {
  const owner = req.query.owner;
  if (typeof owner !== "string" || !StrKey.isValidEd25519PublicKey(owner)) {
    res.status(400).json({ error: "owner must be a valid Stellar public key" });
    return;
  }

  const page = parsePagination(req.query, {
    defaultLimit: MAX_OWNER_TICKET_PAGE,
    maxLimit: MAX_OWNER_TICKET_PAGE,
  });
  if (!page.ok) {
    res.status(400).json({ error: page.error });
    return;
  }

  const id = u32(req.params.id as string);
  const ownerScVal = new Address(owner).toScVal();
  const ids = (await simulateContractCall(
    "get_tickets_by_owner",
    id,
    ownerScVal,
    u32Num(page.offset),
    u32Num(page.limit)
  )) as number[];
  const tickets = await Promise.all(
    ids.map((ticketId) => simulateContractCall("get_ticket", id, u32Num(ticketId)))
  );
  const data = tickets.map((ticket, i) => ({ id: ids[i], ...serializeBigInt(ticket) as object }));

  if (!page.paginated) {
    res.json(data);
    return;
  }

  const total = Number(await simulateContractCall("owner_ticket_count", id, ownerScVal));
  res.json({ data, total, limit: page.limit, offset: page.offset });
});

export default router;
