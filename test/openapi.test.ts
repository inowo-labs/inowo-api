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

type SpecNode = Record<string, unknown>;

function asObject(value: unknown): SpecNode | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as SpecNode)
    : undefined;
}

/** Resolves a local `#/components/...` pointer inside the parsed spec. */
function resolveRef(ref: string, spec: SpecNode): unknown {
  if (!ref.startsWith("#/")) return undefined;
  return ref.slice(2).split("/").reduce<unknown>(
    (current, key) => asObject(current)?.[key],
    spec
  );
}

/**
 * Yields every object reachable from `node`, following local `$ref`s once so
 * a path's inline schema, the component schema it points at, and that
 * schema's own references are all visited. A shared `seen` set stops the
 * follow-able graph from looping.
 */
function specObjects(node: unknown, spec: SpecNode, seen: Set<unknown>): SpecNode[] {
  if (node === null || typeof node !== "object" || seen.has(node)) return [];
  seen.add(node);

  const objects: SpecNode[] = [];
  if (Array.isArray(node)) {
    for (const item of node) objects.push(...specObjects(item, spec, seen));
    return objects;
  }

  const obj = node as SpecNode;
  objects.push(obj);

  const ref = obj.$ref;
  if (typeof ref === "string") {
    objects.push(...specObjects(resolveRef(ref, spec), spec, seen));
  }
  for (const value of Object.values(obj)) {
    objects.push(...specObjects(value, spec, seen));
  }
  return objects;
}

/**
 * Collects parameter usages — objects sitting inside a `parameters` array —
 * rather than every object that happens to have `name` and `in` keys, so the
 * shared `EventId` definition under `components.parameters` is not itself
 * judged against the rule it defines.
 */
function parameterObjects(
  node: unknown,
  parentKey: string | null,
  spec: SpecNode,
  seen: Set<unknown>
): SpecNode[] {
  if (node === null || typeof node !== "object" || seen.has(node)) return [];
  seen.add(node);

  if (Array.isArray(node)) {
    return node.flatMap((item) => parameterObjects(item, parentKey, spec, seen));
  }

  const obj = node as SpecNode;
  const found: SpecNode[] = parentKey === "parameters" ? [obj] : [];

  const ref = obj.$ref;
  if (typeof ref === "string") {
    found.push(...parameterObjects(resolveRef(ref, spec), null, spec, seen));
  }
  for (const [key, value] of Object.entries(obj)) {
    found.push(...parameterObjects(value, key, spec, seen));
  }
  return found;
}

/** Every `[name, propertySchema]` pair in any schema the spec defines. */
function specProperties(spec: SpecNode): [string, unknown][] {
  const pairs: [string, unknown][] = [];
  for (const obj of specObjects(spec, spec, new Set())) {
    const properties = asObject(obj.properties);
    if (!properties) continue;
    for (const [name, property] of Object.entries(properties)) pairs.push([name, property]);
  }
  return pairs;
}

/** True when a property schema is the shared Stroops schema, directly or via allOf. */
function referencesStroops(property: unknown): boolean {
  const schema = asObject(property);
  if (!schema) return false;
  if (schema.$ref === "#/components/schemas/Stroops") return true;
  return (
    Array.isArray(schema.allOf) &&
    schema.allOf.some(
      (entry) => asObject(entry)?.$ref === "#/components/schemas/Stroops"
    )
  );
}

function queryParam(path: SpecNode, name: string): SpecNode | undefined {
  const get = asObject(path.get);
  const parameters = get?.parameters;
  if (!Array.isArray(parameters)) return undefined;
  for (const parameter of parameters) {
    const obj = asObject(parameter);
    if (obj?.name === name) return obj;
  }
  return undefined;
}

function schemaProperties(spec: SpecNode, schemaName: string): SpecNode {
  const schema = asObject(
    asObject(asObject(spec.components)?.schemas)?.[schemaName]
  );
  return (asObject(schema?.properties) ?? {}) as SpecNode;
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

  // Monetary fields are decimal strings because i128 overflows JavaScript's
  // safe integer range, so the whole spec must share the one Stroops schema
  // rather than re-deriving "string, maybe pattern" inline. Tier `remaining`
  // (tickets left) and `total_events` (a count) are numbers, deliberately
  // outside the amount-like pattern below.
  it("uses the shared Stroops schema for every amount-like field", () => {
    const spec = parse(loadOpenApiSpec().yaml) as unknown as SpecNode;
    const amountLike =
      /amount|balance|funding_goal|price|released|budget|total_(?!events)/;

    const offenders = specProperties(spec)
      .filter(([name]) => amountLike.test(name))
      .filter(([, property]) => !referencesStroops(property))
      .map(([name]) => name);

    expect(offenders, "amount-like fields not referencing #/components/schemas/Stroops").toEqual(
      []
    );
  });

  it("defines every id path parameter as the shared EventId and every address-like parameter as StellarAddress", () => {
    const spec = parse(loadOpenApiSpec().yaml) as unknown as SpecNode;
    // Address-bearing parameter names across the spec: the {address} path
    // segments plus the `owner` query filter, which is also a Stellar key.
    const addressLike = new Set(["address", "owner", "organizer", "sponsor", "recipient"]);
    const offenders: string[] = [];

    for (const usage of parameterObjects(spec, null, spec, new Set())) {
      // A `$ref` usage carries no name of its own — resolve it to judge the
      // parameter it points at; an inline definition is judged as written.
      const target = typeof usage.$ref === "string" ? asObject(resolveRef(usage.$ref, spec)) : undefined;
      const effective = target ?? usage;
      const name = effective.name;
      const location = effective.in;
      if (typeof name !== "string" || typeof location !== "string") continue;

      if (location === "path" && name === "id" && usage.$ref !== "#/components/parameters/EventId") {
        offenders.push(`id path parameter not referencing #/components/parameters/EventId`);
      }
      if (
        addressLike.has(name) &&
        asObject(effective.schema)?.$ref !== "#/components/schemas/StellarAddress"
      ) {
        offenders.push(`${location} parameter "${name}" not referencing #/components/schemas/StellarAddress`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("carries realistic examples on the five highest-traffic routes", () => {
    const spec = parse(loadOpenApiSpec().yaml) as unknown as SpecNode;
    const paths = (spec.paths ?? {}) as Record<string, SpecNode>;

    // Request side: the pagination and filter parameters render their example
    // in Swagger UI's "Try it out" form.
    expect(queryParam(paths["/api/events"], "limit")?.example).toBeTypeOf("number");
    expect(queryParam(paths["/api/events"], "offset")?.example).toBeTypeOf("number");
    expect(
      queryParam(paths["/api/addresses/{address}/activity"], "address")?.example
    ).toBeTypeOf("string");

    // Response side: the schemas these routes return spell out what real data
    // looks like, not just its types.
    const event = schemaProperties(spec, "Event");
    expect(event.name?.example).toBeTypeOf("string");
    expect(event.venue?.example).toBeTypeOf("string");
    expect(event.description?.example).toBeTypeOf("string");
    expect(event.date_unix?.example).toBeTypeOf("number");

    const balanceSchema = asObject(
      asObject(
        asObject(
          asObject(asObject(paths["/api/events/{id}/balance"]?.get)?.responses)?.["200"]
        )?.content
      )?.["application/json"]
    )?.schema;
    expect(
      asObject(asObject(asObject(balanceSchema)?.properties)?.event_id)?.example
    ).toBeTypeOf("number");
    expect(asObject(asObject(asObject(spec.components)?.schemas)?.Stroops)?.example).toBeTypeOf(
      "string"
    );

    const activityItem = schemaProperties(spec, "ActivityItem");
    expect(activityItem.event_id?.example).toBeTypeOf("number");
    expect(activityItem.tx_hash?.example).toBeTypeOf("string");

    const platformStats = schemaProperties(spec, "PlatformStats");
    expect(platformStats.total_events?.example).toBeTypeOf("number");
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
