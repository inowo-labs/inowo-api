import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  ContractError,
  ContractErrorCode,
  RpcTimeoutError,
  RpcUnavailableError,
} from "../src/lib/errors";
import { createApp } from "../src/app";

const { simulateContractCall } = vi.hoisted(() => ({ simulateContractCall: vi.fn() }));
vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: (...args: unknown[]) => simulateContractCall(...args),
  rpcCacheStats: () => ({ hits: 3, misses: 2, size: 2, ttlMs: 10_000 }),
}));

// Shape returned by scValToNative for an Event: i128/u64 as bigint, unit enum as ["Active"].
function rawEvent(overrides: Record<string, unknown> = {}) {
  return {
    organizer: "GORGANIZER",
    name: "Stellar Meetup",
    description: "Monthly meetup",
    venue: "Lagos",
    date_unix: 1_760_000_000n,
    funding_goal: 500_000_000n,
    funding_deadline: 1_755_000_000n,
    balance: 120_000_000n,
    status: ["Active"],
    ...overrides,
  };
}

function mockCalls(handlers: Record<string, (...args: unknown[]) => unknown>) {
  simulateContractCall.mockImplementation(async (fn: string, ...args: unknown[]) => {
    const handler = handlers[fn];
    if (!handler) throw new Error(`unexpected contract call: ${fn}`);
    return handler(...args);
  });
}

const app = createApp();

beforeEach(() => {
  simulateContractCall.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/events/:id/status", () => {
  it("returns the status name, not the array index", async () => {
    mockCalls({ get_event: () => rawEvent({ status: ["Ended"] }) });

    const res = await request(app).get("/api/events/0/status");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: 0, status: "Ended" });
  });
});

describe("GET /api/events/:id", () => {
  it("serializes bigints and normalizes status", async () => {
    mockCalls({ get_event: () => rawEvent() });

    const res = await request(app).get("/api/events/3");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: 3,
      name: "Stellar Meetup",
      date_unix: 1_760_000_000,
      funding_goal: "500000000",
      funding_deadline: 1_755_000_000,
      balance: "120000000",
      status: "Active",
    });
  });

  it("returns 404 when the contract reports EventNotFound", async () => {
    mockCalls({
      get_event: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "event not found", code: 3 });
  });

  it.each(["-1", "abc", "1.5", "4294967296"])("rejects invalid id %s with 400", async (id) => {
    const res = await request(app).get(`/api/events/${id}`);

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });
});

describe("error responses", () => {
  it("never leaks RPC diagnostics in a 500", async () => {
    mockCalls({
      get_event: () => {
        throw new Error("HostError: Error(WasmVm, InvalidAction)\nEvent log: secret diagnostics");
      },
    });

    const res = await request(app).get("/api/events/0");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal server error" });
  });

  it("maps RPC timeouts to 504", async () => {
    mockCalls({
      get_event: () => {
        throw new RpcTimeoutError("RPC request timed out");
      },
    });

    const res = await request(app).get("/api/events/0");

    expect(res.status).toBe(504);
  });

  it("maps RPC network failures to 502", async () => {
    mockCalls({
      get_event: () => {
        throw new RpcUnavailableError("RPC request failed: getaddrinfo EAI_AGAIN");
      },
    });

    const res = await request(app).get("/api/events/0");

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "upstream RPC unavailable" });
  });

  it("returns 404 for nested resources of a missing event", async () => {
    mockCalls({
      get_sponsorships: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/sponsorships");

    expect(res.status).toBe(404);
  });

  it("returns 404 for a missing ticket", async () => {
    mockCalls({
      get_ticket: () => {
        throw new ContractError(ContractErrorCode.TicketNotFound);
      },
    });

    const res = await request(app).get("/api/events/0/tickets/7");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "ticket not found", code: 4 });
  });

  it("returns JSON 404 for unknown routes", async () => {
    const res = await request(app).get("/nope");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not found" });
  });
});

describe("GET /api/events", () => {
  it("lists events with ids and sorts by date", async () => {
    const events = [
      rawEvent({ name: "Later", date_unix: 2_000n }),
      rawEvent({ name: "Sooner", date_unix: 1_000n }),
    ];
    mockCalls({
      event_count: () => 2,
      get_event: () => events.shift(),
    });

    const res = await request(app).get("/api/events?sort=date");

    expect(res.status).toBe(200);
    expect(res.body.map((e: { name: string }) => e.name)).toEqual(["Sooner", "Later"]);
    expect(res.body[0]).toMatchObject({ id: 1, status: "Active" });
  });
});

describe("request logger", () => {
  it("sets X-Response-Time without crashing the server", async () => {
    const res = await request(app).get("/health");
    const second = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["x-response-time"]).toMatch(/^\d+(\.\d+)?ms$/);
    expect(second.status).toBe(200);
  });
});

describe("GET /api/events/:id/payouts", () => {
  it("lists payouts with ids, string amounts, and numeric timestamps", async () => {
    const payouts = [
      {
        recipient: "GVENUE",
        amount: 25_000_000n,
        line_id: 0,
        memo: "Venue hire",
        timestamp: 1_790_500_000n,
        receipt_hash: null,
        receipt_uri: null,
      },
      {
        recipient: "GCREW",
        amount: 15_000_000n,
        line_id: 1,
        memo: "AV crew",
        timestamp: 1_790_500_100n,
        receipt_hash: null,
        receipt_uri: null,
      },
    ];
    mockCalls({
      payout_count: () => 2,
      get_payout: () => payouts.shift(),
    });

    const res = await request(app).get("/api/events/1/payouts");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 0,
        recipient: "GVENUE",
        amount: "25000000",
        line_id: 0,
        memo: "Venue hire",
        timestamp: 1_790_500_000,
        receipt_hash: null,
        receipt_uri: null,
      },
      {
        id: 1,
        recipient: "GCREW",
        amount: "15000000",
        line_id: 1,
        memo: "AV crew",
        timestamp: 1_790_500_100,
        receipt_hash: null,
        receipt_uri: null,
      },
    ]);
  });

  it("hex-encodes an attached receipt hash and passes through its URI", async () => {
    mockCalls({
      payout_count: () => 1,
      get_payout: () => ({
        recipient: "GVENUE",
        amount: 25_000_000n,
        line_id: 0,
        memo: "Venue hire",
        timestamp: 1_790_500_000n,
        receipt_hash: new Uint8Array(32).fill(0xab),
        receipt_uri: "ipfs://bafy-receipt",
      }),
    });

    const res = await request(app).get("/api/events/1/payouts");

    expect(res.body[0].receipt_hash).toBe("ab".repeat(32));
    expect(res.body[0].receipt_uri).toBe("ipfs://bafy-receipt");
  });

  it("returns an empty list when nothing has been released", async () => {
    mockCalls({ payout_count: () => 0 });

    const res = await request(app).get("/api/events/0/payouts");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns 404 for a missing event", async () => {
    mockCalls({
      payout_count: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/payouts");

    expect(res.status).toBe(404);
  });
});

describe("GET /api/events/:id/budget-lines", () => {
  it("lists budget lines with ids, string amounts, and purposes", async () => {
    const lines = [
      { recipient: "GVENUE", amount: 400_000_000n, purpose: "Venue hire", released: 400_000_000n },
      { recipient: "GCATERER", amount: 210_000_000n, purpose: "Catering", released: 0n },
    ];
    mockCalls({
      budget_line_count: () => 2,
      get_budget_line: () => lines.shift(),
    });

    const res = await request(app).get("/api/events/1/budget-lines");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { id: 0, recipient: "GVENUE", amount: "400000000", purpose: "Venue hire", released: "400000000" },
      { id: 1, recipient: "GCATERER", amount: "210000000", purpose: "Catering", released: "0" },
    ]);
  });

  it("returns an empty list when no budget has been published", async () => {
    mockCalls({ budget_line_count: () => 0 });

    const res = await request(app).get("/api/events/0/budget-lines");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("hides a removed line (amount zeroed, not deleted) instead of exposing the sentinel", async () => {
    const lines = [
      { recipient: "GVENUE", amount: 400_000_000n, purpose: "Venue hire", released: 0n },
      { recipient: "GCATERER", amount: 0n, purpose: "Wrong amount", released: 0n },
    ];
    mockCalls({
      budget_line_count: () => 2,
      get_budget_line: () => lines.shift(),
    });

    const res = await request(app).get("/api/events/1/budget-lines");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { id: 0, recipient: "GVENUE", amount: "400000000", purpose: "Venue hire", released: "0" },
    ]);
  });

  it("returns 404 for a missing event", async () => {
    mockCalls({
      budget_line_count: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/budget-lines");

    expect(res.status).toBe(404);
  });
});

describe("GET /api/events/:id/balance", () => {
  it("includes the total released from escrow", async () => {
    mockCalls({
      get_event: () => rawEvent({ balance: 0n, funding_goal: 200_000_000n }),
      total_released: () => 40_000_000n,
    });

    const res = await request(app).get("/api/events/1/balance");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      event_id: 1,
      balance: "0",
      funding_goal: "200000000",
      total_released: "40000000",
    });
  });
});

describe("GET /health", () => {
  it("reports RPC cache statistics", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.rpcCache).toEqual({ hits: 3, misses: 2, size: 2, ttlMs: 10_000 });
  });
});
