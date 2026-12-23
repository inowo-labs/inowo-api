import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { absolutePath as swaggerUiAssetsPath } from "swagger-ui-dist";
import eventsRouter from "./routes/events";
import addressesRouter from "./routes/addresses";
import activityRouter from "./routes/activity";
import statsRouter from "./routes/stats";
import { rpcCacheStats, rpcServer } from "./lib/stellar";
import { getIndexerDb } from "./lib/indexerDb";
import { loadOpenApiSpec } from "./lib/openapi";
import { errorHandler } from "./middleware/errorHandler";
import { requestLogger } from "./middleware/requestLogger";
import { requestId } from "./middleware/requestId";
import { setDefaultGetCacheControl } from "./middleware/cacheControl";

const DOCS_PAGE = `<!doctype html>
<html>
  <head>
    <title>Inowo API docs</title>
    <link rel="stylesheet" href="/docs/swagger-ui.css" />
    <link rel="icon" href="/docs/favicon-32x32.png" />
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="/docs/swagger-ui-bundle.js"></script>
    <script>
      window.onload = () => {
        window.ui = SwaggerUIBundle({
          url: "/openapi.json",
          dom_id: "#swagger-ui",
          presets: [SwaggerUIBundle.presets.apis],
        });
      };
    </script>
  </body>
</html>`;

// A readiness probe has to fail fast, not wait out the RPC client's own
// timeout, so both of its checks race a much shorter deadline instead.
const READY_TIMEOUT_MS = 2_000;

async function raceDeadline<T>(call: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("readiness check timed out")), READY_TIMEOUT_MS);
  });
  try {
    // The call is deferred into the promise so a synchronously throwing
    // client (e.g. an unconfigured endpoint) is rejected rather than thrown
    // straight out of the call site.
    return await Promise.race([Promise.resolve().then(call), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function createApp() {
  const app = express();

  const limiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later." },
  });

  app.use(helmet());
  app.use(
    cors({
      origin: process.env.CORS_ORIGIN?.split(",") ?? "*",
    })
  );
  app.use(express.json());
  app.use(limiter);
  app.use(requestId);
  app.use(requestLogger);
  app.use(setDefaultGetCacheControl);

  const startedAt = Date.now();

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      version: process.env.npm_package_version ?? "unknown",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      network: process.env.STELLAR_RPC_URL,
      contractId: process.env.INOWO_CONTRACT_ID,
      rpcCache: rpcCacheStats(),
    });
  });

  app.get("/ready", async (_req, res) => {
    // Load balancers and orchestrators need a different signal from /health:
    // not "the process is up" but "its two dependencies answer right now" —
    // one lightweight live call against the Soroban RPC endpoint and one
    // read against the indexer's SQLite database.
    const [rpc, indexerDb] = await Promise.all([
      raceDeadline(() => rpcServer.getLatestLedger())
        .then(() => "ok" as const)
        .catch(() => "unreachable" as const),
      Promise.resolve()
        .then(() => {
          getIndexerDb().getCursor();
          return "ok" as const;
        })
        .catch(() => "unreachable" as const),
    ]);

    const checks = { rpc, indexer_db: indexerDb };
    if (rpc === "ok" && indexerDb === "ok") {
      res.json({ status: "ready", checks });
      return;
    }

    const reason = [
      rpc !== "ok" ? "Soroban RPC endpoint unreachable" : null,
      indexerDb !== "ok" ? "indexer db unreachable" : null,
    ]
      .filter((part): part is string => part !== null)
      .join("; ");
    res.status(503).json({ status: "unavailable", checks, reason });
  });

  app.get("/version", (_req, res) => {
    res.json({
      sha:
        process.env.GIT_COMMIT_SHA ??
        process.env.GITHUB_SHA ??
        process.env.BUILD_SHA ??
        process.env.GIT_SHA ??
        "unknown",
    });
  });

  app.get("/openapi.json", (_req, res) => {
    res.json(loadOpenApiSpec().json);
  });
  app.get("/openapi.yaml", (_req, res) => {
    res
      .set("Content-Type", "application/yaml; charset=utf-8")
      .send(loadOpenApiSpec().yaml);
  });
  app.get("/docs", (_req, res) => {
    res.type("html").send(DOCS_PAGE);
  });
  // swagger-ui-dist ships its own index.html and swagger-initializer.js,
  // pointed at the Swagger Petstore demo. Block both so /docs always serves
  // our page above instead, which points Swagger UI at /openapi.json.
  const BLOCKED_DOCS_FILES = new Set(["/index.html", "/swagger-initializer.js"]);
  app.use("/docs", (req, res, next) => {
    if (BLOCKED_DOCS_FILES.has(req.path)) {
      res.status(404).json({ error: "not found" });
      return;
    }
    next();
  });
  app.use("/docs", express.static(swaggerUiAssetsPath(), { index: false }));

  app.use("/api/events", eventsRouter);
  app.use("/api/addresses", addressesRouter);
  app.use("/api/activity", activityRouter);
  app.use("/api/stats", statsRouter);
  app.use((_req, res) => {
    res.status(404).json({ error: "not found" });
  });
  app.use(errorHandler);

  return app;
}
