import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openIndexerDb, type IndexerDb } from "../src/indexer/store";
import { fixtures } from "./indexer/fixtures";

const { simulateContractCall } = vi.hoisted(() => ({ simulateContractCall: vi.fn() }));
vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: (...args: unknown[]) => simulateContractCall(...args),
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
  simulateContractCall.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/stats", () => {
  it("returns all zeros when nothing has happened yet", async () => {
    simulateContractCall.mockResolvedValue(0);

    const res = await request(app).get("/api/stats");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      total_events: 0,
      total_sponsored: "0",
      total_ticket_sales: "0",
      total_released: "0",
      total_refunded: "0",
    });
  });

  it("takes total_events from the contract's event_count, not the indexer", async () => {
    simulateContractCall.mockResolvedValue(7);

    const res = await request(app).get("/api/stats");

    expect(res.body.total_events).toBe(7);
    expect(simulateContractCall).toHaveBeenCalledWith("event_count");
  });

  it("sums sponsorships, ticket sales, payouts, and both refund types across every event", async () => {
    simulateContractCall.mockResolvedValue(1);
    indexerDb.applyPage(
      [
        fixtures.sponsored({ id: "s1" }),
        fixtures.sponsored({ id: "s2" }),
        fixtures.ticketPurchased({ id: "t1" }),
        fixtures.fundsReleased({ id: "f1" }),
        fixtures.ticketRefunded({ id: "r1" }),
        fixtures.sponsorshipRefunded({ id: "r2" }),
      ],
      "c",
      1000
    );

    const res = await request(app).get("/api/stats");

    expect(res.body).toMatchObject({
      total_sponsored: "80000000", // two 40_000_000 sponsorships
      total_ticket_sales: "50000000",
      total_released: "25000000",
      // ticket_refunded (50_000_000) + sponsorship_refunded (40_000_000)
      total_refunded: "90000000",
    });
  });

  it("sums correctly past JavaScript's safe-integer range (BigInt, not float SUM)", async () => {
    simulateContractCall.mockResolvedValue(1);
    // 9007199254740992 + 1 loses to float rounding (both add to the same
    // float64), so this fails if platformTotals ever used SQL SUM() or
    // Number() instead of BigInt.
    const insert = indexerDb.raw.prepare(
      `INSERT INTO sponsored (id, ledger, ledger_closed_at, tx_hash, event_id, sponsor, amount)
       VALUES (@id, @ledger, @closed, @tx, @event_id, @sponsor, @amount)`
    );
    insert.run({
      id: "big1",
      ledger: 1,
      closed: "2026-01-01T00:00:00Z",
      tx: "tx-big1",
      event_id: 0,
      sponsor: "GSPONSOR",
      amount: "9007199254740992",
    });
    insert.run({
      id: "big2",
      ledger: 2,
      closed: "2026-01-01T00:00:00Z",
      tx: "tx-big2",
      event_id: 0,
      sponsor: "GSPONSOR",
      amount: "1",
    });

    const res = await request(app).get("/api/stats");

    expect(res.body.total_sponsored).toBe("9007199254740993");
  });
});
