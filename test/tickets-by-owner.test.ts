import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { simulateContractCall } = vi.hoisted(() => ({ simulateContractCall: vi.fn() }));
vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: (...args: unknown[]) => simulateContractCall(...args),
  rpcCacheStats: () => ({ hits: 0, misses: 0, size: 0, ttlMs: 0 }),
}));

import { createApp } from "../src/app";

const MAX_OWNER_TICKET_PAGE = 50;
const app = createApp();
const OWNER = "GASCJ5XMP6A5DZYTBX6NFG2RBGIR2GGZRRYUCAUZ5LRV2ENGOKQLLEJA";

/** Ticket id `i` (owned by OWNER) paid a price that grows with `i`. */
function ticket(i: number) {
  return {
    event_id: 0,
    tier_index: 0,
    owner: OWNER,
    redeemed: false,
    price_paid: BigInt((i + 1) * 1_000_000),
    refunded: false,
  };
}

function mockContract(total: number) {
  simulateContractCall.mockImplementation(async (fn: string, ...args: xdr.ScVal[]) => {
    if (fn === "owner_ticket_count") return total;
    if (fn === "get_tickets_by_owner") {
      const [, , offsetArg, limitArg] = args;
      const offset = Number(scValToNative(offsetArg));
      const limit = Math.min(Number(scValToNative(limitArg)), MAX_OWNER_TICKET_PAGE);
      const end = Math.min(offset + limit, total);
      return Array.from({ length: Math.max(0, end - offset) }, (_, i) => offset + i);
    }
    if (fn === "get_ticket") {
      const [, ticketIdArg] = args;
      return ticket(Number(scValToNative(ticketIdArg)));
    }
    throw new Error(`unexpected contract call: ${fn}`);
  });
}

beforeEach(() => {
  simulateContractCall.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/events/:id/tickets?owner=", () => {
  it("400s when owner is missing", async () => {
    const res = await request(app).get("/api/events/0/tickets");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("400s when owner isn't a valid Stellar public key", async () => {
    const res = await request(app).get("/api/events/0/tickets?owner=not-an-address");

    expect(res.status).toBe(400);
    expect(simulateContractCall).not.toHaveBeenCalled();
  });

  it("returns a bare array of ticket ids with their data, with ids attached", async () => {
    mockContract(2);

    const res = await request(app).get(`/api/events/0/tickets?owner=${OWNER}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toEqual([
      { id: 0, event_id: 0, tier_index: 0, owner: OWNER, redeemed: false, price_paid: "1000000", refunded: false },
      { id: 1, event_id: 0, tier_index: 0, owner: OWNER, redeemed: false, price_paid: "2000000", refunded: false },
    ]);
  });

  it("returns an empty array for an address that never held a ticket here", async () => {
    mockContract(0);

    const res = await request(app).get(`/api/events/0/tickets?owner=${OWNER}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns a page with data/total/limit/offset when limit or offset is sent", async () => {
    mockContract(10);

    const res = await request(app).get(`/api/events/0/tickets?owner=${OWNER}&limit=4&offset=2`);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(10);
    expect(res.body.limit).toBe(4);
    expect(res.body.offset).toBe(2);
    expect(res.body.data.map((t: { id: number }) => t.id)).toEqual([2, 3, 4, 5]);
  });

  it("calls the contract with (0, MAX_OWNER_TICKET_PAGE) when neither limit nor offset is sent", async () => {
    mockContract(3);

    await request(app).get(`/api/events/0/tickets?owner=${OWNER}`);

    const call = simulateContractCall.mock.calls.find((c) => c[0] === "get_tickets_by_owner");
    const [, , , offsetArg, limitArg] = call!;
    expect(scValToNative(offsetArg)).toBe(0);
    expect(scValToNative(limitArg)).toBe(MAX_OWNER_TICKET_PAGE);
  });

  it("caps the limit at MAX_OWNER_TICKET_PAGE even if a larger one is requested", async () => {
    mockContract(60);

    const res = await request(app).get(`/api/events/0/tickets?owner=${OWNER}&limit=200`);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/limit must be an integer between 1 and 50/);
  });

  it("404s for a missing event", async () => {
    simulateContractCall.mockImplementation(async (fn: string) => {
      if (fn === "get_tickets_by_owner" || fn === "owner_ticket_count") {
        const { ContractError, ContractErrorCode } = await import("../src/lib/errors");
        throw new ContractError(ContractErrorCode.EventNotFound);
      }
      throw new Error(`unexpected contract call: ${fn}`);
    });

    const res = await request(app).get(`/api/events/99/tickets?owner=${OWNER}`);

    expect(res.status).toBe(404);
  });
});
