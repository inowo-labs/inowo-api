import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { openIndexerDb, type IndexerDb } from "../src/indexer/store";
import { fixtures, makeEvent, BUYER, RECIPIENT } from "./indexer/fixtures";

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
  simulateContractCall.mockResolvedValue({
    status: ["Active"],
    date_unix: 0n,
    funding_deadline: 0n,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/events/:id/tickets/:ticketId/owner-history", () => {
  it("returns every transfer of the ticket, oldest first, with from and to", async () => {
    indexerDb.applyPage(
      [
        // Ticket 3 changes hands twice; the later transfer is inserted first to
        // prove ordering comes from the ledger, not insertion order.
        fixtures.ticketTransferred({ id: "x2", ledger: 1002, txHash: "tx-late" }),
        fixtures.ticketTransferred({ id: "x1", ledger: 1001, txHash: "tx-early" }),
        // A different ticket (id 4) must not leak into ticket 3's history.
        makeEvent(
          {
            name: "ticket_transferred",
            topicFields: [nativeToScVal(0, { type: "u32" }), nativeToScVal(BUYER, { type: "address" })],
            data: { to: RECIPIENT, ticket_id: 4 },
          },
          { id: "x3", ledger: 1003 }
        ),
      ],
      "c",
      1003
    );

    const res = await request(app).get("/api/events/0/tickets/3/owner-history");

    expect(res.status).toBe(200);
    expect(res.body.event_id).toBe(0);
    expect(res.body.ticket_id).toBe(3);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data.map((row: { ledger: number }) => row.ledger)).toEqual([1001, 1002]);
    expect(res.body.data[0]).toEqual({
      from: BUYER,
      to: RECIPIENT,
      ledger: 1001,
      timestamp: "2026-01-01T00:00:00Z",
      tx_hash: "tx-early",
    });
  });

  it("returns an empty history for a ticket that was never transferred", async () => {
    const res = await request(app).get("/api/events/0/tickets/9/owner-history");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: 0, ticket_id: 9, data: [] });
  });

  it("400s for a ticket id that is not a non-negative integer", async () => {
    const res = await request(app).get("/api/events/0/tickets/-1/owner-history");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("400s for an invalid event id", async () => {
    const res = await request(app).get("/api/events/abc/tickets/3/owner-history");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("ignores other event types on the same event", async () => {
    indexerDb.applyPage([fixtures.sponsored({ id: "s1" })], "c", 1000);

    const res = await request(app).get("/api/events/0/tickets/3/owner-history");

    expect(res.body.data).toEqual([]);
  });
});
