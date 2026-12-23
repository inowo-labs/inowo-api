import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /ready is the only route that touches the RPC server and the indexer db
// directly, so both are mocked here: the ledger call stands in for "the RPC
// endpoint answers" and the cursor read for "the SQLite file answers".
const { getLatestLedger } = vi.hoisted(() => ({ getLatestLedger: vi.fn() }));
const { getIndexerDb } = vi.hoisted(() => ({ getIndexerDb: vi.fn() }));

vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: vi.fn(),
  rpcCacheStats: () => ({ hits: 0, misses: 0, size: 0, ttlMs: 0 }),
  rpcServer: { getLatestLedger: () => getLatestLedger() },
}));

vi.mock("../src/lib/indexerDb", () => ({ getIndexerDb: () => getIndexerDb() }));

import { createApp } from "../src/app";

const app = createApp();

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  getLatestLedger.mockReset();
  getIndexerDb.mockReset();
});

describe("GET /ready", () => {
  it("returns 200 with ok checks when both the RPC endpoint and the indexer db answer", async () => {
    getLatestLedger.mockResolvedValue({ sequence: 42, protocolVersion: 22 });
    getIndexerDb.mockReturnValue({ getCursor: () => ({ cursor: "c", lastLedger: 42 }) });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ready",
      checks: { rpc: "ok", indexer_db: "ok" },
    });
  });

  it("returns 503 naming the RPC endpoint when it cannot be reached", async () => {
    getLatestLedger.mockRejectedValue(new Error("connect ECONNREFUSED"));
    getIndexerDb.mockReturnValue({ getCursor: () => ({ cursor: "c", lastLedger: 42 }) });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("unavailable");
    expect(res.body.checks).toEqual({ rpc: "unreachable", indexer_db: "ok" });
    expect(res.body.reason).toMatch(/RPC/);
  });

  it("returns 503 naming the indexer db when it cannot be read", async () => {
    getLatestLedger.mockResolvedValue({ sequence: 42, protocolVersion: 22 });
    getIndexerDb.mockReturnValue({
      getCursor: () => {
        throw new Error("SQLITE_CANTOPEN");
      },
    });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("unavailable");
    expect(res.body.checks).toEqual({ rpc: "ok", indexer_db: "unreachable" });
    expect(res.body.reason).toMatch(/indexer db/);
  });
});
