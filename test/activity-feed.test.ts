import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openIndexerDb, type IndexerDb } from "../src/indexer/store";
import { fixtures, ORGANIZER, SPONSOR, BUYER, RECIPIENT } from "./indexer/fixtures";

vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: vi.fn(),
  rpcCacheStats: () => ({ hits: 0, misses: 0, size: 0, ttlMs: 0 }),
}));

let indexerDb: IndexerDb;
const { getIndexerDb } = vi.hoisted(() => ({ getIndexerDb: vi.fn() }));
vi.mock("../src/lib/indexerDb", () => ({ getIndexerDb: () => getIndexerDb() }));

import { createApp } from "../src/app";

const app = createApp();

beforeEach(() => {
  indexerDb = openIndexerDb(":memory:");
  getIndexerDb.mockReturnValue(indexerDb);
});

describe("GET /api/activity", () => {
  it("returns an empty page when nothing has happened yet", async () => {
    const res = await request(app).get("/api/activity");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], total: 0, limit: 20, offset: 0 });
  });

  it("merges every category into one newest-first feed", async () => {
    indexerDb.applyPage(
      [
        fixtures.eventCreated({ id: "e1", ledger: 1000 }),
        fixtures.sponsored({ id: "s1", ledger: 1001 }),
        fixtures.ticketPurchased({ id: "t1", ledger: 1002 }),
        fixtures.fundsReleased({ id: "f1", ledger: 1003 }),
        fixtures.ticketRefunded({ id: "r1", ledger: 1004 }),
        fixtures.sponsorshipRefunded({ id: "r2", ledger: 1005 }),
      ],
      "c",
      1005
    );

    const res = await request(app).get("/api/activity");

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(6);
    expect(res.body.data.map((row: { type: string }) => row.type)).toEqual([
      "sponsorship_refunded",
      "ticket_refunded",
      "funds_released",
      "ticket_purchased",
      "sponsored",
      "event_created",
    ]);
  });

  it("shapes each entry with its own address, omitting amount/ticket_id where they don't apply", async () => {
    indexerDb.applyPage([fixtures.eventCreated({ id: "e1" })], "c", 1000);

    const res = await request(app).get("/api/activity");

    expect(res.body.data[0]).toEqual({
      type: "event_created",
      event_id: 0,
      address: ORGANIZER,
      ledger: 1000,
      timestamp: "2026-01-01T00:00:00Z",
      tx_hash: "tx-e1",
    });
  });

  it("includes amount for a sponsorship and amount+ticket_id for a ticket purchase", async () => {
    indexerDb.applyPage(
      [fixtures.sponsored({ id: "s1" }), fixtures.ticketPurchased({ id: "t1", ledger: 1001 })],
      "c",
      1001
    );

    const res = await request(app).get("/api/activity");

    expect(res.body.data).toEqual([
      {
        type: "ticket_purchased",
        event_id: 0,
        address: BUYER,
        amount: "50000000",
        ticket_id: 3,
        ledger: 1001,
        timestamp: "2026-01-01T00:00:00Z",
        tx_hash: "tx-t1",
      },
      {
        type: "sponsored",
        event_id: 0,
        address: SPONSOR,
        amount: "40000000",
        ledger: 1000,
        timestamp: "2026-01-01T00:00:00Z",
        tx_hash: "tx-s1",
      },
    ]);
  });

  it("shows the recipient for a payout", async () => {
    indexerDb.applyPage([fixtures.fundsReleased({ id: "f1" })], "c", 1000);

    const res = await request(app).get("/api/activity");

    expect(res.body.data[0].address).toBe(RECIPIENT);
  });

  it("paginates with ?limit= and ?offset=", async () => {
    indexerDb.applyPage(
      [
        fixtures.sponsored({ id: "s1", ledger: 1000 }),
        fixtures.sponsored({ id: "s2", ledger: 1001 }),
        fixtures.sponsored({ id: "s3", ledger: 1002 }),
      ],
      "c",
      1002
    );

    const res = await request(app).get("/api/activity?limit=1&offset=1");

    expect(res.body).toMatchObject({ total: 3, limit: 1, offset: 1 });
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].tx_hash).toBe("tx-s2"); // newest first, so offset 1 skips s3
  });

  it("400s for an invalid limit, without touching the index", async () => {
    const res = await request(app).get("/api/activity?limit=0");

    expect(res.status).toBe(400);
    expect(getIndexerDb).not.toHaveBeenCalled();
  });

  it("ignores event types the feed doesn't cover, e.g. ticket_redeemed", async () => {
    indexerDb.applyPage([fixtures.ticketRedeemed({ id: "k1" })], "c", 1000);

    const res = await request(app).get("/api/activity");

    expect(res.body).toEqual({ data: [], total: 0, limit: 20, offset: 0 });
  });
});
