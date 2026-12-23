import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";

vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: vi.fn(),
  rpcCacheStats: () => ({ hits: 0, misses: 0, size: 0, ttlMs: 0 }),
}));

const app = createApp();

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("unrecognised routes", () => {
  it("return a JSON 404 with the catch-all shape", async () => {
    const res = await request(app).get("/api/nonexistent");

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.body).toEqual({ error: "not found" });
  });
});

describe("GET /docs", () => {
  it("serves an HTML Swagger UI page, not JSON", async () => {
    const res = await request(app).get("/docs");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.text).toContain("swagger-ui");
  });
});

describe("GET /version", () => {
  it("returns the git commit SHA", async () => {
    process.env.GIT_COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";

    const res = await request(app).get("/version");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sha: "0123456789abcdef0123456789abcdef01234567" });

    delete process.env.GIT_COMMIT_SHA;
  });

  it("returns unknown when no commit SHA is configured", async () => {
    delete process.env.GIT_COMMIT_SHA;
    delete process.env.GITHUB_SHA;
    delete process.env.BUILD_SHA;
    delete process.env.GIT_SHA;

    const res = await request(app).get("/version");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sha: "unknown" });
  });
});

describe("security headers", () => {
  it("sets a short Cache-Control header for GET responses", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-cache, max-age=0");
  });

  // Helmet should apply to all responses, not just successful ones
  it("includes helmet security headers on a 400 response", async () => {
    const res = await request(app).get("/api/addresses/not-an-address/activity");

    expect(res.status).toBe(400);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("includes helmet security headers on a 404 response", async () => {
    const res = await request(app).get("/api/nonexistent");

    expect(res.status).toBe(404);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("request IDs", () => {
  it("returns an X-Request-Id header on successful responses", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns an X-Request-Id header on error responses too, unique per request", async () => {
    const notFound = await request(app).get("/api/nonexistent");
    const badRequest = await request(app).get("/api/addresses/not-an-address/activity");

    expect(notFound.status).toBe(404);
    expect(badRequest.status).toBe(400);
    expect(notFound.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(badRequest.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(badRequest.headers["x-request-id"]).not.toBe(notFound.headers["x-request-id"]);
  });
});

describe("rate-limit headers", () => {
  // Rate-limit headers should be present on all responses, not just when limited
  it("includes rate-limit headers on a normal response", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    // standardHeaders: true sends RateLimit-* headers
    expect(res.headers["ratelimit-limit"]).toBeDefined();
    expect(res.headers["ratelimit-remaining"]).toBeDefined();
  });

  it("includes rate-limit headers on the events endpoint", async () => {
    // Use the events-list endpoint which has its own stricter limiter (10/min)
    const res = await request(app).get("/api/events");

    expect(res.status).toBe(200);
    expect(res.headers["ratelimit-limit"]).toBeDefined();
    expect(res.headers["ratelimit-remaining"]).toBeDefined();
  });
});
