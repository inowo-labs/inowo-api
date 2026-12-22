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
    const handler = handlers[fn] ?? (fn === "get_event" ? () => rawEvent() : undefined);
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
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });
});

describe("GET /api/events/:id", () => {
  it("serializes bigints and normalizes status", async () => {
    mockCalls({ get_event: () => rawEvent() });

    const res = await request(app).get("/api/events/3");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-cache, max-age=0");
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

  it.each(["Ended", "Cancelled"])("uses immutable caching for %s events", async (status) => {
    mockCalls({ get_event: () => rawEvent({ status: [status] }) });

    const res = await request(app).get("/api/events/3");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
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

  it("rejects a non-numeric ticketId with 400 before calling the contract", async () => {
    const res = await request(app).get("/api/events/0/tickets/abc");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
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
  it("returns an empty array when there are no events", async () => {
    mockCalls({ event_count: () => 0 });

    const res = await request(app).get("/api/events");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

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

  it("respects ?sort=date with pagination without double-fetching", async () => {
    const events = [
      rawEvent({ name: "Fourth", date_unix: 4_000n }),
      rawEvent({ name: "First", date_unix: 1_000n }),
      rawEvent({ name: "Third", date_unix: 3_000n }),
      rawEvent({ name: "Second", date_unix: 2_000n }),
    ];
    mockCalls({
      event_count: () => events.length,
      get_event: (arg) => {
        const id = (arg as { u32: () => number }).u32();
        return events[id];
      },
    });

    const res = await request(app).get("/api/events?sort=date&limit=2&offset=1");

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);
    expect(res.body.limit).toBe(2);
    expect(res.body.offset).toBe(1);
    expect(res.body.data.map((e: { name: string }) => e.name)).toEqual(["Second", "Third"]);

    const getEventCalls = simulateContractCall.mock.calls.filter(([fn]) => fn === "get_event");
    expect(getEventCalls).toHaveLength(events.length);
  });

  it("respects ?sort=goal with pagination without double-fetching", async () => {
    const events = [
      rawEvent({ name: "Small", funding_goal: 100n }),
      rawEvent({ name: "Huge", funding_goal: 1_000n }),
      rawEvent({ name: "Medium", funding_goal: 300n }),
      rawEvent({ name: "Large", funding_goal: 600n }),
    ];
    mockCalls({
      event_count: () => events.length,
      get_event: (arg) => {
        const id = (arg as { u32: () => number }).u32();
        return events[id];
      },
    });

    const res = await request(app).get("/api/events?sort=goal&limit=2&offset=1");

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);
    expect(res.body.limit).toBe(2);
    expect(res.body.offset).toBe(1);
    expect(res.body.data.map((e: { name: string }) => e.name)).toEqual(["Large", "Medium"]);

    const getEventCalls = simulateContractCall.mock.calls.filter(([fn]) => fn === "get_event");
    expect(getEventCalls).toHaveLength(events.length);
  });

  it("returns 400 when unpaginated event_count exceeds the threshold", async () => {
    mockCalls({ event_count: () => 201 });

    const res = await request(app).get("/api/events");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/paginate/i);
    expect(simulateContractCall).toHaveBeenCalledTimes(1);
    expect(simulateContractCall).toHaveBeenCalledWith("event_count");
  });

  it("allows paginated requests when event_count exceeds the threshold", async () => {
    mockCalls({
      event_count: () => 201,
      get_event: (arg) => rawEvent({ name: `Event ${(arg as { u32: () => number }).u32()}` }),
    });

    const res = await request(app).get("/api/events?limit=2&offset=0");

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(201);
    expect(res.body.data).toHaveLength(2);
  });
});

describe("GET /api/events/count", () => {
  it("returns zero when there are no events", async () => {
    mockCalls({ event_count: () => 0 });

    const res = await request(app).get("/api/events/count");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ count: 0 });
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
  it("returns 304 for an immutable payout response with a matching If-None-Match", async () => {
    mockCalls({
      get_event: () => rawEvent({ status: ["Ended"] }),
      payout_count: () => 1,
      get_payout: () => ({
        recipient: "GVENUE",
        amount: 25_000_000n,
        line_id: 0,
        memo: "Venue hire",
        timestamp: 1_790_500_000n,
        receipt_hash: null,
        receipt_uri: null,
      }),
    });

    const first = await request(app).get("/api/events/1/payouts");
    const etag = first.headers["etag"];
    expect(etag).toBeDefined();

    const repeated = await request(app)
      .get("/api/events/1/payouts")
      .set("If-None-Match", etag);

    expect(repeated.status).toBe(304);
    expect(repeated.headers["etag"]).toBe(etag);
  });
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

  it("returns payouts in ascending id order", async () => {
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
      {
        recipient: "GCATERER",
        amount: 10_000_000n,
        line_id: 2,
        memo: "Catering",
        timestamp: 1_790_500_200n,
        receipt_hash: null,
        receipt_uri: null,
      },
    ];
    mockCalls({
      payout_count: () => 3,
      get_payout: () => payouts.shift(),
    });

    const res = await request(app).get("/api/events/1/payouts");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.body.map((payout: { id: number }) => payout.id)).toEqual([0, 1, 2]);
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

describe("GET /api/events/:id/receipts", () => {
  it("rejects a non-numeric id with 400 before calling the contract", async () => {
    const res = await request(app).get("/api/events/abc/receipts");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("returns only payouts with a receipt attached, in payout-id order", async () => {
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
        receipt_hash: new Uint8Array(32).fill(0xcd),
        receipt_uri: "ipfs://bafy-crew",
      },
      {
        recipient: "GCATERER",
        amount: 10_000_000n,
        line_id: 2,
        memo: "Catering",
        timestamp: 1_790_500_200n,
        receipt_hash: null,
        receipt_uri: null,
      },
      {
        recipient: "GHOSTING",
        amount: 5_000_000n,
        line_id: 0,
        memo: "Hosting",
        timestamp: 1_790_500_300n,
        receipt_hash: new Uint8Array(32).fill(0xef),
        receipt_uri: null,
      },
    ];
    mockCalls({
      payout_count: () => 4,
      get_payout: () => payouts.shift(),
    });

    const res = await request(app).get("/api/events/1/receipts");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 1,
        recipient: "GCREW",
        amount: "15000000",
        line_id: 1,
        memo: "AV crew",
        timestamp: 1_790_500_100,
        receipt_hash: "cd".repeat(32),
        receipt_uri: "ipfs://bafy-crew",
      },
      {
        id: 3,
        recipient: "GHOSTING",
        amount: "5000000",
        line_id: 0,
        memo: "Hosting",
        timestamp: 1_790_500_300,
        receipt_hash: "ef".repeat(32),
        receipt_uri: null,
      },
    ]);
  });

  it("returns an empty list when no payout has a receipt yet", async () => {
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

    const res = await request(app).get("/api/events/1/receipts");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns 404 for a missing event", async () => {
    mockCalls({
      payout_count: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/receipts");

    expect(res.status).toBe(404);
  });
});

describe("GET /api/events/:id/budget-lines", () => {
  it("rejects a non-numeric id with 400 before calling the contract", async () => {
    const res = await request(app).get("/api/events/abc/budget-lines");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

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

  it("returns lines in ascending id order", async () => {
    const lines = [
      { recipient: "GVENUE", amount: 400_000_000n, purpose: "Venue hire", released: 0n },
      { recipient: "GCATERER", amount: 210_000_000n, purpose: "Catering", released: 0n },
      { recipient: "GAVCREW", amount: 100_000_000n, purpose: "AV crew", released: 0n },
    ];
    mockCalls({
      budget_line_count: () => 3,
      get_budget_line: () => lines.shift(),
    });

    const res = await request(app).get("/api/events/1/budget-lines");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.body.map((l: { id: number }) => l.id)).toEqual([0, 1, 2]);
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

describe("GET /api/events/:id/budget-total", () => {
  it("rejects a non-numeric id with 400 before calling the contract", async () => {
    const res = await request(app).get("/api/events/abc/budget-total");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("sums every active line and excludes removed ones", async () => {
    const lines = [
      { recipient: "GVENUE", amount: 400_000_000n, purpose: "Venue hire", released: 0n },
      { recipient: "GCATERER", amount: 0n, purpose: "Removed by organizer", released: 0n },
      { recipient: "GAVCREW", amount: 210_000_000n, purpose: "AV crew", released: 0n },
    ];
    mockCalls({
      budget_line_count: () => 3,
      get_budget_line: () => lines.shift(),
    });

    const res = await request(app).get("/api/events/1/budget-total");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: 1, budget_total: "610000000" });
  });

  it("returns \"0\" when no budget has been published", async () => {
    mockCalls({ budget_line_count: () => 0 });

    const res = await request(app).get("/api/events/0/budget-total");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: 0, budget_total: "0" });
  });

  it("sums past JavaScript's safe-integer range without losing precision", async () => {
    const lines = [
      { recipient: "GA", amount: 9_007_199_254_740_992n, purpose: "Large", released: 0n },
      { recipient: "GB", amount: 1n, purpose: "One more", released: 0n },
    ];
    mockCalls({
      budget_line_count: () => 2,
      get_budget_line: () => lines.shift(),
    });

    const res = await request(app).get("/api/events/1/budget-total");

    expect(res.body.budget_total).toBe("9007199254740993");
  });

  it("returns 404 for a missing event", async () => {
    mockCalls({
      budget_line_count: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/budget-total");

    expect(res.status).toBe(404);
  });
});

describe("budget-lines and payouts consistency", () => {
  it("every payout's line_id refers to a real budget line that received it", async () => {
    const lines = [
      { recipient: "GVENUE", amount: 400_000_000n, purpose: "Venue hire", released: 25_000_000n },
      { recipient: "GCATERER", amount: 210_000_000n, purpose: "Catering", released: 0n },
    ];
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
    ];
    mockCalls({
      budget_line_count: () => 2,
      get_budget_line: () => lines.shift(),
      payout_count: () => 1,
      get_payout: () => payouts.shift(),
    });

    const linesRes = await request(app).get("/api/events/1/budget-lines");
    const payoutsRes = await request(app).get("/api/events/1/payouts");

    expect(linesRes.status).toBe(200);
    expect(payoutsRes.status).toBe(200);
    const lineIds = new Set(linesRes.body.map((line: { id: number }) => line.id));
    for (const payout of payoutsRes.body as { line_id: number; amount: string }[]) {
      expect(lineIds.has(payout.line_id)).toBe(true);
    }
    expect(linesRes.body[0].released).toBe(payoutsRes.body[0].amount);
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
  it("reports a non-negative uptime in seconds", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(typeof res.body.uptimeSeconds).toBe("number");
    expect(res.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it("reports RPC cache statistics", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.rpcCache).toEqual({ hits: 3, misses: 2, size: 2, ttlMs: 10_000 });
  });
});

describe("GET /api/events/:id/tiers/remaining", () => {
  it("returns remaining tickets for each tier when partially sold", async () => {
    mockCalls({
      get_tiers: () => [
        { name: "General", price: "1000000", supply_cap: 100, tickets_sold: 60 },
        { name: "VIP", price: "5000000", supply_cap: 20, tickets_sold: 15 },
      ],
    });

    const res = await request(app).get("/api/events/1/tiers/remaining");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toEqual({ event_id: 1, tier_index: 0, remaining: 40 });
    expect(res.body[1]).toEqual({ event_id: 1, tier_index: 1, remaining: 5 });
  });

  it("returns remaining tickets for each tier when sold out", async () => {
    mockCalls({
      get_tiers: () => [
        { name: "General", price: "1000000", supply_cap: 50, tickets_sold: 50 },
        { name: "VIP", price: "5000000", supply_cap: 10, tickets_sold: 10 },
      ],
    });

    const res = await request(app).get("/api/events/1/tiers/remaining");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toEqual({ event_id: 1, tier_index: 0, remaining: 0 });
    expect(res.body[1]).toEqual({ event_id: 1, tier_index: 1, remaining: 0 });
  });

  it("returns 404 for a missing event", async () => {
    mockCalls({
      get_tiers: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/tiers/remaining");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "event not found", code: 3 });
  });

  it("rejects a non-numeric id with 400 before calling the contract", async () => {
    const res = await request(app).get("/api/events/abc/tiers/remaining");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });
});

describe("events-list rate limiter scope", () => {
  it("throttles the list route only, not single-event routes under the same prefix", async () => {
    // Both limiters hold state across requests, and this file's shared app has
    // already served many, so load a fresh app (and a fresh module-level
    // eventsListLimiter) exactly the way test/pagination.test.ts does.
    vi.resetModules();
    const { createApp: createFreshApp } = await import("../src/app");
    const fresh = createFreshApp();

    mockCalls({
      event_count: () => 0,
      get_event: () => rawEvent(),
    });

    // One request more than eventsListLimiter's threshold (10/min), so this
    // burst would trip the strict limiter if it were wrongly scoped to the
    // /api/events prefix rather than the list route alone.
    const burst = 11;

    const singleEvent = await Promise.all(
      Array.from({ length: burst }, () => request(fresh).get("/api/events/0/status"))
    );
    expect(singleEvent.map((res) => res.status)).toEqual(Array.from({ length: burst }, () => 200));

    // Control: the same-size burst against the list route does get throttled.
    const list = await Promise.all(
      Array.from({ length: burst }, () => request(fresh).get("/api/events"))
    );
    expect(list.filter((res) => res.status === 429).length).toBeGreaterThanOrEqual(1);
  });
});

describe("GET /api/events/:id/budget-released-total", () => {
  it("rejects a non-numeric id with 400 before calling the contract", async () => {
    const res = await request(app).get("/api/events/abc/budget-released-total");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("sums released across fully, partially, and un-released lines", async () => {
    const lines = [
      { recipient: "GVENUE", amount: 400_000_000n, purpose: "Venue hire", released: 400_000_000n },
      { recipient: "GCATERER", amount: 210_000_000n, purpose: "Catering", released: 100_000_000n },
      { recipient: "GAVCREW", amount: 100_000_000n, purpose: "AV crew", released: 0n },
    ];
    mockCalls({
      budget_line_count: () => 3,
      get_budget_line: () => lines.shift(),
    });

    const res = await request(app).get("/api/events/1/budget-released-total");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: 1, budget_released_total: "500000000" });
  });

  it("returns \"0\" when no budget has been published", async () => {
    mockCalls({ budget_line_count: () => 0 });

    const res = await request(app).get("/api/events/0/budget-released-total");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ event_id: 0, budget_released_total: "0" });
  });

  it("returns 404 for a missing event", async () => {
    mockCalls({
      budget_line_count: () => {
        throw new ContractError(ContractErrorCode.EventNotFound);
      },
    });

    const res = await request(app).get("/api/events/99/budget-released-total");

    expect(res.status).toBe(404);
  });
});
