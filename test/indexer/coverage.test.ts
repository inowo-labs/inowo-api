import { describe, expect, it } from "vitest";
import { KNOWN_EVENT_TABLES } from "../../src/indexer/decode";
import { CONTRACT_EVENT_NAMES } from "../../src/indexer/contractEvents";

describe("indexer coverage of contract events", () => {
  it("every contract event has a decoder and table", () => {
    const missing = CONTRACT_EVENT_NAMES.filter((name) => !KNOWN_EVENT_TABLES.includes(name));
    expect(missing, `contract events with no indexer decoder/table: ${missing.join(", ")}`).toEqual([]);
  });

  it("every decoder corresponds to a contract event", () => {
    const extra = KNOWN_EVENT_TABLES.filter((name) => !(CONTRACT_EVENT_NAMES as readonly string[]).includes(name));
    expect(extra, `decoders with no contract event listed: ${extra.join(", ")}`).toEqual([]);
  });
});
