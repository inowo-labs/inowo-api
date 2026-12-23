import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../src/lib/logger";
import { requestLogger } from "../src/middleware/requestLogger";
import { requestId } from "../src/middleware/requestId";

// A bare app with only the request-id and logger middlewares mounted, so
// nothing else can change what gets logged for these requests.
function appWithLogger() {
  const app = express();
  app.use(requestId);
  app.use(requestLogger);
  app.get("/echo", (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

afterEach(() => {
  delete process.env.LOG_FORMAT;
  vi.restoreAllMocks();
});

describe("requestId", () => {
  it("returns the request's ID as an X-Request-Id response header, unique per request", async () => {
    const first = await request(appWithLogger()).get("/echo");
    const second = await request(appWithLogger()).get("/echo");

    expect(first.headers["x-request-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(second.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.headers["x-request-id"]).not.toBe(first.headers["x-request-id"]);
  });

  it("logs the request's own ID on its log line, so reports correlate to logs", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});

    const res = await request(appWithLogger()).get("/echo");

    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    expect(info.mock.calls[0][0]).toContain(`req=${res.headers["x-request-id"]}`);
  });
});

describe("requestLogger", () => {
  it("logs method, URL, status and elapsed time once the response finishes", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});

    await request(appWithLogger()).get("/echo");

    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    expect(info.mock.calls[0][0]).toMatch(/^GET \/echo 200 — \d+\.\d+ms req=[0-9a-f-]{36}$/);
  });

  // Documents what the logger writes today: the log line uses the full
  // originalUrl, so the query string is logged verbatim with no redaction.
  // No query parameter is sensitive at present. If one ever is, redact it in
  // requestLogger first and update this expectation to match.
  it("logs the query string verbatim, with no redaction", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});

    await request(appWithLogger()).get("/echo?owner=GABC&apiKey=secret");

    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    expect(info.mock.calls[0][0]).toMatch(
      /^GET \/echo\?owner=GABC&apiKey=secret 200 — \d+\.\d+ms req=[0-9a-f-]{36}$/
    );
  });

  it("emits one parseable JSON object per request when LOG_FORMAT=json", async () => {
    process.env.LOG_FORMAT = "json";
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});

    await request(appWithLogger()).get("/echo?owner=GABC");

    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    const entry = JSON.parse(info.mock.calls[0][0]);
    expect(entry).toEqual({
      level: "info",
      timestamp: expect.any(String),
      method: "GET",
      path: "/echo?owner=GABC",
      status: 200,
      durationMs: expect.any(Number),
    });
  });

  // Anything other than "json" — a typo, or the var simply being unset —
  // must fall back to the plain-text line rather than crash or log nothing.
  it("falls back to the text line for an unrecognized LOG_FORMAT value", async () => {
    process.env.LOG_FORMAT = "xml";
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});

    await request(appWithLogger()).get("/echo");

    await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    expect(info.mock.calls[0][0]).toMatch(/^GET \/echo 200 — \d+\.\d+ms$/);
  });
});
