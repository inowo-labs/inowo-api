# Incident runbook: Soroban RPC upstream is down

Audience: the on-call engineer for `inowo-api`. Timebox each step to a few
minutes; the whole triage below is designed to take under ten.

## 1. Confirm this is the cause

- `curl -s $API_URL/health` — the process itself answering (`status: "ok"`)
  while API routes fail rules out an app-side crash or bad deploy.
- `curl -s $API_URL/ready` — expect `checks.rpc: "unreachable"` and a `reason`
  naming the Soroban RPC endpoint. If `indexer_db` is the failing check instead,
  this is not the incident you are looking for; treat it as an indexer/db
  incident.
- Logs: every line for the failing requests carries the same `req=<uuid>` as
  the `X-Request-Id` response header the caller received, so a user report
  maps straight to its lines. On this incident those lines contain
  `upstream RPC timed out` (504s) or `upstream RPC unavailable` (502s).
- Early-warning signal: `slow RPC simulation <func> — <ms>ms` warnings
  preceding the outage indicate RPC degradation before it failed outright.
- Independently: `curl -s $STELLAR_RPC_URL` (or the provider's status page)
  failing confirms the upstream itself, not this API's networking.

## 2. What users see

Every read endpoint backed by an RPC simulation starts returning
`502 {"error":"upstream RPC unavailable"}` or
`504 {"error":"upstream RPC timed out"}`; request IDs still work, and
`/health`, `/version`, `/openapi.json`, and `/docs` keep serving. Writes are
unaffected: they are signed by users' wallets and submitted to the chain
directly, so no funds or on-chain state are at risk — this is a read-path
degradation only.

## 3. What to tell users

Post a short notice: "Read API requests are failing or slow because our
Soroban RPC provider is degraded. On-chain state and any submitted
transactions are unaffected. Reads will recover as soon as we switch to a
backup RPC endpoint." Include the incident start time and this runbook's link.

## 4. Mitigate: switch to a backup RPC endpoint

1. Obtain a working backup Soroban RPC URL for the same network passphrase.
2. Set the environment accordingly and restart the API:
   - Primary swap: `STELLAR_RPC_URL=<backup-url>`
   - Or, keeping the primary and letting the API retry a backup
     automatically: `STELLAR_RPC_URL_FALLBACK=<backup-url>` — a failed
     primary simulation is retried once against it.
3. Verify recovery: `curl -s $API_URL/ready` returns `200` with
   `checks.rpc: "ok"`, then spot-check `GET /api/events/count` (a 200 with a
   numeric `count`). The request IDs in these responses confirm fresh calls.
4. Watch the logs for a few minutes: no new `req=<uuid> ... 502/504` lines
   and no `slow RPC simulation` warnings means the incident is mitigated.

## 5. Follow-up

- If the outage was preceded by slow-RPC warnings, consider lowering
  `RPC_SLOW_MS` so the next degradation pages earlier.
- Keep `STELLAR_RPC_URL_FALLBACK` configured even after recovery; it costs
  nothing on the happy path and is the fastest mitigation next time.
- Record the incident (times, provider, mitigation) in the team's incident
  log and file any provider ticket from the request IDs observed.
