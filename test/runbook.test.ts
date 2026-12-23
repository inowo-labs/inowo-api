import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

describe("docs/INCIDENT_RPC_DOWN.md", () => {
  it("exists as the RPC-down incident runbook", () => {
    expect(existsSync(join(ROOT, "docs/INCIDENT_RPC_DOWN.md"))).toBe(true);
  });

  it("covers confirming, communicating, and mitigating the incident", () => {
    const runbook = readFileSync(join(ROOT, "docs/INCIDENT_RPC_DOWN.md"), "utf8");

    // Confirming the cause: health vs readiness signals and log markers.
    expect(runbook).toContain("/health");
    expect(runbook).toContain("/ready");
    expect(runbook).toContain("req=");
    expect(runbook).toContain("502");
    expect(runbook).toContain("504");

    // Telling users what they see and that on-chain state is unaffected.
    expect(runbook).toMatch(/what users see/i);
    expect(runbook).toMatch(/what to tell users/i);
    expect(runbook).toContain("unaffected");

    // Switching to a backup RPC endpoint.
    expect(runbook).toContain("STELLAR_RPC_URL_FALLBACK");
    expect(runbook).toContain("STELLAR_RPC_URL=");
  });
});
