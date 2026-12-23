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

  // --- consistency checks shared across the whole spec ---------------------

  const STROOPS_REF = "#/components/schemas/Stroops";
  const ADDRESS_SCHEMA_REF = "#/components/schemas/StellarAddress";

  /** Property names that hold USDC amounts (stroops) rather than counts. */
  const MONETARY_PROPERTY =
    /^(amount|balance|funding_goal|price|price_paid|released|budget_total|budget_released_total|total_received|total_raised|total_sponsored|total_ticket_sales|total_released|total_refunded)$/;

  /**
   * Property names that merely look amount-ish but are documented counts in
   * this API: `remaining` is tickets left in a tier, `total`/`total_events`
   * are row/event counts, and so on.
   */
  const COUNT_PROPERTY =
    /^(remaining|total|total_events|count|ticket_count|supply_cap|tickets_sold|events_created|events_ended|events_cancelled)$/;

  /** Any property whose name mentions money/page math must be in one of the two lists above. */
  const AMOUNT_ISH_NAME = /amount|balance|price|total|budget|releas|remaining|goal/i;

  function isStroops(node: unknown): boolean {
    if (!node || typeof node !== "object") return false;
    const schema = node as { $ref?: string; allOf?: unknown[] };
    if (schema.$ref === STROOPS_REF) return true;
    return (
      Array.isArray(schema.allOf) &&
      schema.allOf.some((entry) => (entry as { $ref?: string }).$ref === STROOPS_REF)
    );
  }

  /** Every `[location, propertyName, propertySchema]` triple anywhere in the spec. */
  function collectProperties(node: unknown, prefix: string): [string, string, unknown][] {
    if (Array.isArray(node)) {
      return node.flatMap((entry) => collectProperties(entry, prefix));
    }
    if (!node || typeof node !== "object") return [];

    const record = node as Record<string, unknown>;
    const own: [string, string, unknown][] =
      record.properties && typeof record.properties === "object"
        ? Object.entries(record.properties as Record<string, unknown>).map(([name, prop]) => [
            prefix,
            name,
            prop,
          ])
        : [];

    return [
      ...own,
      ...Object.entries(record).flatMap(([key, value]) =>
        key === "properties"
          ? Object.entries(record.properties as Record<string, unknown>).flatMap(([name, prop]) =>
              collectProperties(prop, `${prefix}.${name}`)
            )
          : collectProperties(value, `${prefix}.${key}`)
      ),
    ];
  }

  it("types every amount-like property as the shared Stroops schema", () => {
    const spec = parse(loadOpenApiSpec().yaml);

    const offenders: string[] = [];
    for (const [location, name, prop] of collectProperties(spec, "spec")) {
      if (!AMOUNT_ISH_NAME.test(name)) continue;

      if (MONETARY_PROPERTY.test(name)) {
        if (!isStroops(prop)) offenders.push(`${location}.${name} is not a Stroops reference`);
      } else if (!COUNT_PROPERTY.test(name)) {
        offenders.push(
          `${location}.${name} looks amount-like but is classified neither monetary nor a count`
        );
      }
    }

    expect(offenders).toEqual([]);
  });

  it("shares the EventId and StellarAddress definitions for every id/address path parameter", () => {
    const spec = parse(loadOpenApiSpec().yaml) as {
      components: {
        parameters: Record<string, { schema?: { $ref?: string; type?: string } }>;
      };
      paths: Record<string, Record<string, { parameters?: unknown[] }>>;
    };

    expect(spec.components.parameters.EventId.schema).toEqual({
      type: "integer",
      minimum: 0,
      maximum: 4294967295,
    });
    expect(spec.components.parameters.StellarAddress.schema?.$ref).toBe(ADDRESS_SCHEMA_REF);

    const methods = ["get", "post", "put", "patch", "delete"];
    const offenders: string[] = [];

    for (const [path, pathItem] of Object.entries(spec.paths)) {
      for (const method of methods) {
        const operation = pathItem[method];
        if (!operation) continue;

        for (const entry of operation.parameters ?? []) {
          const param = entry as {
            $ref?: string;
            name?: string;
            in?: string;
            schema?: { $ref?: string };
          };
          if (param.$ref || param.in !== "path") continue;

          if (param.name === "id") {
            offenders.push(`${method.toUpperCase()} ${path} defines its own id parameter`);
          } else if ((param.name ?? "").includes("address")) {
            offenders.push(`${method.toUpperCase()} ${path} defines its own address parameter`);
          }
        }
      }
    }

    // Every templated {id}/{address} path must actually use the shared refs.
    const paths = Object.keys(spec.paths);
    const eventIdRefs = (JSON.stringify(spec.paths).match(/#\/components\/parameters\/EventId/g) ?? []).length;
    const addressParamRefs = (JSON.stringify(spec.paths).match(/#\/components\/parameters\/StellarAddress/g) ?? []).length;

    expect(paths.filter((p) => p.includes("{id}"))).toHaveLength(eventIdRefs);
    expect(paths.filter((p) => p.includes("{address}"))).toHaveLength(addressParamRefs);
    expect(offenders).toEqual([]);
  });

  it("documents request/response examples for the five highest-traffic routes", () => {
    const spec = parse(loadOpenApiSpec().yaml) as {
      components: { parameters: Record<string, { example?: unknown }> };
      paths: Record<string, { get: { responses: Record<string, { content?: Record<string, { example?: unknown }> }> } } }>;
    };

    const EXAMPLED_ROUTES = [
      "/api/events",
      "/api/events/{id}",
      "/api/events/{id}/balance",
      "/api/addresses/{address}/activity",
      "/api/stats",
    ];

    const missing: string[] = [];
    for (const path of EXAMPLED_ROUTES) {
      const media = spec.paths[path]?.get?.responses?.["200"]?.content?.["application/json"];
      if (media?.example === undefined) missing.push(`${path} has no 200 response example`);
    }

    // The request side of those routes is exampled via the shared components.
    expect(spec.components.parameters.EventId.example).toBe(3);
    expect(typeof spec.components.parameters.StellarAddress.example).toBe("string");
    expect(missing).toEqual([]);

    // Amounts in the examples are realistic stroops strings, not bare numbers.
    const balance = spec.paths["/api/events/{id}/balance"].get.responses["200"].content?.[
      "application/json"
    ]?.example as Record<string, unknown>;
    for (const key of ["balance", "funding_goal", "total_released"]) {
      expect(typeof balance[key]).toBe("string");
      expect(balance[key]).toMatch(/^[0-9]+$/);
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
