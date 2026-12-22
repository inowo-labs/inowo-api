import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { openIndexerDb, type IndexerDb } from "../src/indexer/store";
import { fixtures, makeEvent, ORGANIZER, SPONSOR, BUYER, RECIPIENT } from "./indexer/fixtures";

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

  it("keeps ticket_id 0 in a ticket_purchased row instead of omitting it", async () => {
    indexerDb.applyPage(
      [
        makeEvent(
          {
            name: "ticket_purchased",
            topicFields: [nativeToScVal(0, { type: "u32" }), nativeToScVal(BUYER, { type: "address" })],
            data: { ticket_id: 0, tier_index: 0, price: 50_000_000n },
          },
          { id: "t0" }
        ),
      ],
      "c",
      1000
    );

    const res = await request(app).get("/api/activity");

    expect(res.body.data[0]).toHaveProperty("ticket_id", 0);
  });

  it("adds ticket transfers as their own type, addressed to the recipient", async () => {
    indexerDb.applyPage([fixtures.ticketTransferred({ id: "x1", ledger: 1001 })], "c", 1001);

    const res = await request(app).get("/api/activity");

    expect(res.body.total).toBe(1);
    expect(res.body.data).toEqual([
      {
        type: "ticket_transferred",
        event_id: 0,
        address: RECIPIENT,
        ticket_id: 3,
        ledger: 1001,
        timestamp: "2026-01-01T00:00:00Z",
        tx_hash: "tx-x1",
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

  it("400s for a negative offset", async () => {
    const res = await request(app).get("/api/activity?offset=-1");

    expect(res.status).toBe(400);
    expect(getIndexerDb).not.toHaveBeenCalled();
  });

  it("ignores event types the feed doesn't cover, e.g. ticket_redeemed", async () => {
    indexerDb.applyPage([fixtures.ticketRedeemed({ id: "k1" })], "c", 1000);

    const res = await request(app).get("/api/activity");

    expect(res.body).toEqual({ data: [], total: 0, limit: 20, offset: 0 });
  });

  describe("?type= filter", () => {
    function seedEveryType() {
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
    }

    it("returns only the requested type and excludes every other", async () => {
      seedEveryType();

      const res = await request(app).get("/api/activity?type=sponsored");

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data.map((row: { type: string }) => row.type)).toEqual(["sponsored"]);
    });

    it("accepts several types, comma-separated or repeated, still newest first", async () => {
      seedEveryType();

      const commaSeparated = await request(app).get("/api/activity?type=sponsored,funds_released");
      const repeated = await request(app).get("/api/activity?type=sponsored&type=funds_released");

      for (const res of [commaSeparated, repeated]) {
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(2);
        expect(res.body.data.map((row: { type: string }) => row.type)).toEqual([
          "funds_released",
          "sponsored",
        ]);
      }
    });

    it("counts and pages only the matching rows", async () => {
      indexerDb.applyPage(
        [
          fixtures.sponsored({ id: "s1", ledger: 1001 }),
          fixtures.ticketPurchased({ id: "t1", ledger: 1002 }),
          fixtures.sponsored({ id: "s2", ledger: 1003 }),
          fixtures.sponsored({ id: "s3", ledger: 1004 }),
        ],
        "c",
        1004
      );

      const res = await request(app).get("/api/activity?type=sponsored&limit=1&offset=1");

      expect(res.body).toMatchObject({ total: 3, limit: 1, offset: 1 });
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].tx_hash).toBe("tx-s2");
    });

    it("returns every type when ?type= is absent", async () => {
      seedEveryType();

      const res = await request(app).get("/api/activity");

      expect(res.body.total).toBe(6);
    });

    it.each(["type=ticket_redeemed", "type=", "type=sponsored,bogus"])(
      "400s for ?%s without touching the index",
      async (query) => {
        const res = await request(app).get(`/api/activity?${query}`);

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/type must be one or more of/);
        expect(getIndexerDb).not.toHaveBeenCalled();
      }
    );
  });

  describe("?event_id= filter", () => {
    function insertSponsored(id: string, eventId: number, ledger: number) {
      indexerDb.raw
        .prepare(
          `INSERT INTO sponsored (id, ledger, ledger_closed_at, tx_hash, event_id, sponsor, amount)
           VALUES (@id, @ledger, @closed, @tx, @event_id, @sponsor, @amount)`
        )
        .run({
          id,
          ledger,
          closed: "2026-01-01T00:00:00Z",
          tx: `tx-${id}`,
          event_id: eventId,
          sponsor: SPONSOR,
          amount: "1000",
        });
    }

    it("returns only the requested event's rows", async () => {
      indexerDb.applyPage([fixtures.eventCreated({ id: "e1", ledger: 1000 })], "c", 1000);
      insertSponsored("s-event-1", 1, 1001);
      insertSponsored("s-event-2", 2, 1002);

      const res = await request(app).get("/api/activity?event_id=1");

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data.map((row: { event_id: number }) => row.event_id)).toEqual([1]);
    });

    it("includes every category for that event, excluding other events", async () => {
      // The fixtures all belong to event 0.
      indexerDb.applyPage(
        [
          fixtures.eventCreated({ id: "e1", ledger: 1000 }),
          fixtures.sponsored({ id: "s1", ledger: 1001 }),
          fixtures.ticketPurchased({ id: "t1", ledger: 1002 }),
        ],
        "c",
        1002
      );
      insertSponsored("s-event-3", 3, 1003);

      const res = await request(app).get("/api/activity?event_id=0");

      expect(res.body.total).toBe(3);
      expect(res.body.data.every((row: { event_id: number }) => row.event_id === 0)).toBe(true);
    });

    it("combines with ?type=", async () => {
      indexerDb.applyPage(
        [
          fixtures.eventCreated({ id: "e1", ledger: 1000 }),
          fixtures.sponsored({ id: "s1", ledger: 1001 }),
        ],
        "c",
        1001
      );
      insertSponsored("s-event-1", 1, 1002);

      const res = await request(app).get("/api/activity?event_id=0&type=sponsored");

      expect(res.body.total).toBe(1);
      expect(res.body.data[0]).toMatchObject({ type: "sponsored", event_id: 0 });
    });

    it("returns an empty page for an event with no activity", async () => {
      indexerDb.applyPage([fixtures.sponsored({ id: "s1" })], "c", 1000);

      const res = await request(app).get("/api/activity?event_id=42");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: [], total: 0, limit: 20, offset: 0 });
    });

    it.each(["event_id=abc", "event_id=-1", "event_id=", "event_id=4294967296"])(
      "400s for ?%s without touching the index",
      async (query) => {
        const res = await request(app).get(`/api/activity?${query}`);

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/event_id must be a non-negative integer/);
        expect(getIndexerDb).not.toHaveBeenCalled();
      }
    );
  });
});
