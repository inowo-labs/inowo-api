import { readFileSync } from "fs";
import { join } from "path";
import { Validator } from "@seriousme/openapi-schema-validator";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { createApp } from "../src/app";
import { loadOpenApiSpec } from "../src/lib/openapi";

vi.mock("../src/lib/stellar", () => ({
  simulateContractCall: vi.fn(),
  rpcCacheStats: () => ({ hits: 0, misses: 0, size: 0, ttlMs: 0 }),
}));

const ROOT = join(__dirname, "..");
const app = createApp();

// Meta endpoints that serve the docs themselves, not part of the documented
// JSON API surface.
const UNDOCUMENTED = new Set([
  "GET /openapi.json",
  "GET /openapi.yaml",
  "GET /docs",
]);

/**
 * Pulls `router.get("/path", ...)` / `app.get("/path", ...)` calls out of
 * source text. This is a static-text scan, not a real parser or a running
 * Express app, but it is exactly the pair of calls both these files ever
 * make, it needs nothing booted (no env vars, no RPC), and it reads the
 * same source a human reviewing a diff would.
 */
function extractRoutes(source: string): string[] {
  const calls = source.matchAll(/\b(?:router|app)\.get\(\s*["'`]([^"'`]+)["'`]/g);
  return [...calls].map(([, path]) => path);
}

/** Express's `:id` becomes OpenAPI's `{id}`. */
function toOpenApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

/**
 * Discovers mounted routers from app.ts itself -- `import x from "./routes/y"`
 * paired with `app.use("/api/z", x)` -- instead of a hardcoded file list, so
 * a new route file is picked up automatically rather than silently skipped
 * (this bit the diff twice: activity.ts and stats.ts both needed adding by
 * hand before this).
 */
function liveRoutes(): string[] {
  const appSource = readFileSync(join(ROOT, "src/app.ts"), "utf8");
  const appRoutes = extractRoutes(appSource);

  const imports = new Map(
    [...appSource.matchAll(/import\s+(\w+)\s+from\s+["']\.\/routes\/([\w-]+)["']/g)].map(
      ([, importName, file]) => [importName, file]
    )
  );
  const mounts = [...appSource.matchAll(/app\.use\(\s*["']([^"']+)["']\s*,\s*(\w+)\s*\)/g)]
    .map(([, prefix, importName]) => ({ prefix, file: imports.get(importName) }))
    .filter((m): m is { prefix: string; file: string } => m.file !== undefined);

  const routerRoutes = mounts.flatMap(({ prefix, file }) =>
    extractRoutes(readFileSync(join(ROOT, `src/routes/${file}.ts`), "utf8")).map((p) =>
      p === "/" ? prefix : `${prefix}${p}`
    )
  );

  return [...appRoutes, ...routerRoutes].map(toOpenApiPath);
}

function specRoutes(spec: { paths: Record<string, Record<string, unknown>> }): string[] {
  const methods = ["get", "post", "put", "patch", "delete"];
  return Object.entries(spec.paths).flatMap(([path, operations]) =>
    methods.filter((m) => operations[m]).map((m) => `${m.toUpperCase()} ${path}`)
  );
}

describe("openapi.yaml", () => {
  it("is a valid OpenAPI 3.1 document", async () => {
    const validator = new Validator();
    const result = await validator.validate(parse(loadOpenApiSpec().yaml));

    expect(result.valid, JSON.stringify(result.errors, null, 2)).toBe(true);
  });

  it("documents exactly the GET routes the app registers", () => {
    const live = new Set(liveRoutes().map((p) => `GET ${p}`));
    const documented = new Set(specRoutes(parse(loadOpenApiSpec().yaml) as never));

    const undocumented = [...live].filter((r) => !documented.has(r) && !UNDOCUMENTED.has(r));
    const stale = [...documented].filter((r) => !live.has(r) && !UNDOCUMENTED.has(r));

    expect(undocumented, "routes missing from openapi.yaml").toEqual([]);
    expect(stale, "openapi.yaml documents routes that no longer exist").toEqual([]);
  });

  it("gives every schema referenced from a response a description or required fields", () => {
    const spec = parse(loadOpenApiSpec().yaml) as {
      components: { schemas: Record<string, { type?: string; required?: string[] }> };
    };

    for (const [name, schema] of Object.entries(spec.components.schemas)) {
      if (schema.type === "object") {
        expect(schema.required, `${name} should list its required fields`).toBeDefined();
      }
    }
  });
});

describe("GET /openapi.json", () => {
  it("serves exactly the parsed openapi.yaml, so the two can't drift in serialization", async () => {
    const res = await request(app).get("/openapi.json");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(parse(loadOpenApiSpec().yaml));
  });
});

describe("GET /openapi.yaml", () => {
  it("serves the raw OpenAPI YAML with a YAML content type", async () => {
    const res = await request(app).get("/openapi.yaml");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/yaml/);
    expect(res.text).toBe(loadOpenApiSpec().yaml);
    expect(parse(res.text)).toEqual(parse(loadOpenApiSpec().yaml));
  });
});

describe("loadOpenApiSpec caching", () => {
  it("caches the parsed spec after the first load", () => {
    const first = loadOpenApiSpec();
    const second = loadOpenApiSpec();

    expect(first).toBe(second);
    expect(first.json).toBe(second.json);
  });
});
