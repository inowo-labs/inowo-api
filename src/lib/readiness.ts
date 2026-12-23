import { rpcServer } from "./stellar";
import { getIndexerDb } from "./indexerDb";

export interface ReadinessChecks {
  rpc: boolean;
  indexerDb: boolean;
}

/** Live check against the configured Soroban RPC endpoint. */
async function rpcReachable(): Promise<boolean> {
  try {
    const health = await rpcServer.getHealth();
    return health.status === "healthy";
  } catch {
    return false;
  }
}

/** Live check that the indexer's SQLite database can answer a trivial query. */
function indexerDbReachable(): boolean {
  try {
    getIndexerDb().raw.prepare("SELECT 1 AS one").get();
    return true;
  } catch {
    return false;
  }
}

/**
 * Readiness probe backing GET /ready: unlike /health (process liveness),
 * this actually touches the two dependencies the API needs to serve data —
 * the Soroban RPC endpoint and the indexer database.
 */
export async function checkReadiness(): Promise<ReadinessChecks> {
  return {
    rpc: await rpcReachable(),
    indexerDb: indexerDbReachable(),
  };
}
