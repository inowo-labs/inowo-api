import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../src/lib/logger";
import {
  ContractError,
  ContractErrorCode,
  RpcTimeoutError,
  RpcUnavailableError,
} from "../src/lib/errors";
import { warnIfSlowRpcCall, withRpcFallback } from "../src/lib/rpcResilience";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("warnIfSlowRpcCall", () => {
  it("warns when the call took at least the configured threshold", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    warnIfSlowRpcCall("get_event", Date.now() - 8_000, 3_000);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("get_event");
    expect(warn.mock.calls[0][0]).toMatch(/slow/i);
    expect(warn.mock.calls[0][0]).toMatch(/800\dms|8\d{3}ms/);
  });

  it("stays silent for a call under the threshold", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    warnIfSlowRpcCall("get_event", Date.now() - 10, 3_000);

    expect(warn).not.toHaveBeenCalled();
  });
});

describe("withRpcFallback", () => {
  it("retries a retryable primary failure against the fallback and succeeds", async () => {
    const primary = vi.fn().mockRejectedValue(new RpcUnavailableError("connect ECONNREFUSED"));
    const fallback = vi.fn().mockResolvedValue("sim-ok");

    await expect(withRpcFallback(primary, fallback)).resolves.toBe("sim-ok");
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("retries a primary timeout against the fallback too", async () => {
    const fallback = vi.fn().mockResolvedValue("sim-ok");

    await expect(
      withRpcFallback(() => Promise.reject(new RpcTimeoutError("timed out")), fallback)
    ).resolves.toBe("sim-ok");
  });

  it("never calls the fallback when the primary succeeds", async () => {
    const fallback = vi.fn().mockResolvedValue("sim-ok");

    await expect(
      withRpcFallback(() => Promise.resolve("sim-ok"), fallback)
    ).resolves.toBe("sim-ok");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("propagates non-transport errors without retrying the fallback", async () => {
    const fallback = vi.fn().mockResolvedValue("sim-ok");
    const contractError = new ContractError(ContractErrorCode.EventNotFound);

    await expect(
      withRpcFallback(() => Promise.reject(contractError), fallback)
    ).rejects.toBe(contractError);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("preserves today's behavior exactly when no fallback is configured", async () => {
    const timeout = new RpcTimeoutError("timed out");

    await expect(
      withRpcFallback(() => Promise.reject(timeout), undefined)
    ).rejects.toBe(timeout);
  });

  it("surfaces the fallback's own failure when both endpoints fail", async () => {
    const fallbackError = new RpcUnavailableError("fallback also down");

    await expect(
      withRpcFallback(
        () => Promise.reject(new RpcUnavailableError("primary down")),
        () => Promise.reject(fallbackError)
      )
    ).rejects.toBe(fallbackError);
  });
});
