import { describe, expect, it } from "vitest";
import {
  serializeBigInt,
  serializeBudgetLine,
  serializeEvent,
  serializeOrganizerStats,
  serializePayout,
} from "../src/lib/serialize";

describe("serializePayout", () => {
  it("keeps a line_id of 0 as the number 0, not null or omitted", () => {
    const payout = serializePayout(0, {
      recipient: "GRECIPIENT",
      amount: 25_000_000n,
      line_id: 0n,
      memo: "Venue hire",
      timestamp: 1_760_000_000n,
      receipt_hash: null,
      receipt_uri: null,
    });

    expect(payout.line_id).toBe(0);
    expect(JSON.parse(JSON.stringify(payout))).toHaveProperty("line_id", 0);
  });
});

describe("serializeBudgetLine", () => {
  it("distinguishes a removed line from a real zero-released line", () => {
    const removed = serializeBudgetLine(0, {
      recipient: "GREMOVED",
      amount: 0n,
      purpose: "Removed",
      released: 0n,
    });
    const unreleased = serializeBudgetLine(1, {
      recipient: "GLIVE",
      amount: 400_000_000n,
      purpose: "Venue",
      released: 0n,
    });

    expect(removed).toEqual({
      id: 0,
      recipient: "GREMOVED",
      amount: "0",
      purpose: "Removed",
      released: "0",
    });
    expect(unreleased).toEqual({
      id: 1,
      recipient: "GLIVE",
      amount: "400000000",
      purpose: "Venue",
      released: "0",
    });
    expect(removed.amount).not.toBe(unreleased.amount);
  });
});

describe("serializeEvent", () => {
  it("passes through a present funding_deadline as a number", () => {
    const event = serializeEvent({
      organizer: "GORGANIZER",
      name: "Stellar Meetup",
      description: "desc",
      venue: "Lagos",
      date_unix: 1_760_000_000n,
      funding_goal: 500_000_000n,
      funding_deadline: 1_755_000_000n,
      balance: 0n,
      status: ["Active"],
    });

    expect(event.funding_deadline).toBe(1_755_000_000);
  });

  it("serializes funding_deadline exactly equal to zero as null", () => {
    const event = serializeEvent({
      organizer: "GORGANIZER",
      name: "Stellar Meetup",
      description: "desc",
      venue: "Lagos",
      date_unix: 1_760_000_000n,
      funding_goal: 500_000_000n,
      funding_deadline: 0n,
      balance: 0n,
      status: ["Active"],
    });

    expect(event.funding_deadline).toBeNull();
  });

  it("serializes a missing funding_deadline as null, not 0 or NaN", () => {
    // An event created before this field existed on the deployed contract
    // decodes with no funding_deadline key at all — Number(undefined) is
    // NaN, which JSON can't represent (it'd silently become null over the
    // wire either way, masking the bug); asserting on the object directly,
    // before it's ever serialized to JSON, is what actually catches it.
    const event = serializeEvent({
      organizer: "GORGANIZER",
      name: "Stellar Meetup",
      description: "desc",
      venue: "Lagos",
      date_unix: 1_760_000_000n,
      funding_goal: 500_000_000n,
      balance: 0n,
      status: ["Active"],
    });

    expect(event.funding_deadline).toBeNull();
    expect(event.funding_deadline).not.toBeNaN();
  });
});

describe("serializeBigInt", () => {
  it("passes a Uint8Array through unchanged instead of treating it as a plain object", () => {
    const bytes = new Uint8Array(32).fill(0xab);
    expect(serializeBigInt(bytes)).toBe(bytes);
  });

  it("serializes deeply nested payout-shaped objects while preserving structure and other values", () => {
    const receiptHash = new Uint8Array([0xab, 0xcd, 0xef]);
    const payout = {
      id: 7,
      recipient: "GORGANIZER",
      amount: 125_000n,
      memo: "community grant",
      receipt_hash: receiptHash,
      released: true,
      lines: [
        {
          line_id: 2n,
          purpose: "equipment",
          released_amount: 75_000n,
          metadata: {
            labels: ["approved", "reimbursed"],
            optional_amount: 0n,
          },
        },
      ],
    };

    expect(serializeBigInt(payout)).toEqual({
      id: 7,
      recipient: "GORGANIZER",
      amount: "125000",
      memo: "community grant",
      receipt_hash: receiptHash,
      released: true,
      lines: [
        {
          line_id: "2",
          purpose: "equipment",
          released_amount: "75000",
          metadata: {
            labels: ["approved", "reimbursed"],
            optional_amount: "0",
          },
        },
      ],
    });
  });
});

describe("serializeOrganizerStats", () => {
  it("serializes every all-zero field without converting zeros to missing values", () => {
    const stats = serializeOrganizerStats({
      events_created: 0,
      events_ended: 0,
      events_cancelled: 0,
      total_raised: 0n,
      total_released: 0n,
      total_refunded: 0n,
    });

    expect(stats).toEqual({
      events_created: 0,
      events_ended: 0,
      events_cancelled: 0,
      total_raised: "0",
      total_released: "0",
      total_refunded: "0",
    });
    expect(stats.total_raised).not.toBeNull();
    expect(stats.total_raised).not.toBeUndefined();
    expect(stats.total_raised).not.toBe("");
  });
});
