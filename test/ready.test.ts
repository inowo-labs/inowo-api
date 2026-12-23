import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { checkReadiness } from "../src/lib/readiness";

vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: vi.fn(),
  rpcCacheStats: () => ({ hits: 0, misses: 0, size: 0, ttlMs: 0 }),
}));

vi.mock("../src/lib/readiness", () => ({
  checkReadiness: vi.fn(),
}));

const app = createApp();
const checkReadinessMock = vi.mocked(checkReadiness);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  checkReadinessMock.mockReset();
});

describe("GET /ready", () => {
  it("returns 200 when the RPC endpoint and the indexer db are both reachable", async () => {
    checkReadinessMock.mockResolvedValue({ rpc: true, indexerDb: true });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ready",
      checks: { rpc: "ok", indexerDb: "ok" },
    });
  });

  it("returns 503 with a reason naming the RPC endpoint when it is unreachable", async () => {
    checkReadinessMock.mockResolvedValue({ rpc: false, indexerDb: true });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("unavailable");
    expect(res.body.checks.rpc).toBe("unreachable");
    expect(res.body.checks.indexerDb).toBe("ok");
    expect(res.body.reason).toMatch(/rpc/i);
  });

  it("returns 503 with a reason naming the indexer db when it is unreachable", async () => {
    checkReadinessMock.mockResolvedValue({ rpc: true, indexerDb: false });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("unavailable");
    expect(res.body.checks.rpc).toBe("ok");
    expect(res.body.checks.indexerDb).toBe("unreachable");
    expect(res.body.reason).toMatch(/indexer/i);
  });

  it("returns 503 naming both dependencies when neither is reachable", async () => {
    checkReadinessMock.mockResolvedValue({ rpc: false, indexerDb: false });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.reason).toMatch(/rpc/i);
    expect(res.body.reason).toMatch(/indexer/i);
  });
});
