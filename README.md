# Inowo API

Read API for [Inowo](https://github.com/inowo-labs/inowo-Contract) — sponsorship escrow and accountable event budgets on Stellar.

The smart contract is the source of truth for all funds and records. This API reads contract state over Soroban RPC and serves it as JSON, so clients don't need to talk to the chain directly. It is read-only and non-custodial: all writes (creating events, sponsoring, buying tickets, releasing funds, claiming refunds) are signed by the user's wallet and sent straight to the contract — this API never holds custody of funds, signs transactions, or submits on-chain operations. Every response is live from the chain via Soroban RPC simulation; nothing is cached state that can drift from the contract (see the [Caching](#caching) section for the one exception: short-TTL in-memory caching of identical reads).

## Table of Contents

- [Who is this for](#who-is-this-for)
- [Getting started](#getting-started)
- [Caching](#caching)
- [Rate limits](#rate-limits)
- [Logging](#logging)
- [Indexer](#indexer)
- [Stack](#stack)
- [API Reference](#api-reference)
- [Open for contributors](#open-for-contributors)
- [Related repos](#related-repos)
- [License](#license)

## Who is this for

- **API consumers — dashboard and UI builders who want fast reads.** Use this API for event lists, balances, activity feeds, platform stats, and other reads that can tolerate data up to `RPC_CACHE_TTL_MS` behind the chain.
- **Contract integrators — anyone submitting a transaction or needing absolute real-time data.** Talk to the contract directly with your wallet. Creating events, sponsoring, buying tickets, releasing funds, and claiming refunds all happen on-chain; this API never signs or submits transactions.

## Getting started

### Prerequisites

- Node.js 22.12+
- npm

### Install dependencies

```bash
npm install
```

### Set up environment

```bash
cp .env.example .env
# Fill in your values
```

### Run in development mode

```bash
npm run dev
# API runs at http://localhost:3001
```

### Test

```bash
npm test           # unit + route tests (RPC is mocked, no network needed)
npm run typecheck  # type-checks src and tests
```

### Build

```bash
npm run build
```

## Caching

Contract reads are cached in memory for `RPC_CACHE_TTL_MS` (default 10 seconds) so repeated requests don't re-run the same RPC simulation. Concurrent identical requests share one in-flight call. "Not found" answers are cached too; RPC failures never are. Set `RPC_CACHE_TTL_MS=0` to disable. `/health` reports hits, misses, and size.

Data can therefore be up to the TTL behind the chain — writes still go straight to the contract, so this only delays when a new sponsorship or payout appears in API responses.

## Rate limits

The API applies rate limiting to prevent abuse:

| Limiter | Limit | Scope |
|---------|-------|-------|
| Global | 60 requests / minute | All endpoints |
| Events list | 10 requests / minute | `GET /api/events` |

Both limiters include standard `RateLimit-*` headers in every response, so clients can track their remaining quota even before hitting a limit.

When a limit is exceeded, the API returns `429 Too Many Requests` with `{ "error": "Too many requests, please try again later." }`.

## Logging

Every request is logged once it finishes. The default output is one plain-text line (`METHOD /path STATUS — N.Nms`); set `LOG_FORMAT=json` to emit one parseable JSON object per request instead (`level`, `timestamp`, `method`, `path`, `status`, `durationMs`), which is what a log aggregation pipeline expects. Any value other than `json`, including leaving the variable unset, keeps the plain-text line.

## Indexer

A separate worker records every contract event into a local SQLite database, so history that the contract itself can't answer efficiently — "every payout", "everything this address has done" — is a plain SQL query away instead of an unbounded chain scan. `GET /api/events/:id/refunds` and `GET /api/addresses/:address/activity` both read from it instead of the chain.

```bash
npm run indexer        # dev, with auto-restart
npm run start:indexer  # after npm run build
```

- One table per contract event (`event_created`, `sponsored`, `ticket_purchased`, `ticket_transferred`, `tier_updated`, `ticket_redeemed`, `event_ended`, `event_cancelled`, `event_expired`, `ticket_refunded`, `sponsorship_refunded`, `funds_released`, `budget_line_added`, `budget_line_removed`, `receipt_attached`, `tier_added`, `event_details_updated`), each with the event's own fields plus `ledger`, `ledger_closed_at`, and `tx_hash`.
- **Idempotent.** Every row's primary key is the RPC event's own unique ID, so reprocessing the same ledger range — after a crash, or because the RPC occasionally repeats the event at a page boundary — never creates a duplicate.
- **Resumable.** The cursor Soroban RPC returns is stored after every page and picked up again on restart, so nothing is reprocessed or skipped across a restart.
- **Retention-aware.** Soroban RPC only retains recent events (on public testnet, roughly the last week). With no stored cursor and no `INDEXER_START_LEDGER` set, the indexer starts at the current chain tip rather than request ledgers the RPC has already discarded. To backfill further back, set `INDEXER_START_LEDGER` to a ledger still within the RPC's retention window — the indexer logs the RPC's reported floor (`oldestLedger`) if a request falls outside it.
- Unrecognised event types (a future contract upgrade, or a diagnostic event that slipped past the filter) are skipped and logged, not treated as a crash.

Configuration (`.env.example`): `INDEXER_DB_PATH`, `INDEXER_POLL_INTERVAL_MS`, `INDEXER_START_LEDGER`.

## Stack

- **Runtime:** Node.js
- **Framework:** Express
- **Language:** TypeScript
- **Chain access:** `@stellar/stellar-sdk` (Soroban RPC simulation and event polling)
- **Indexer storage:** `better-sqlite3`

## API Reference

The full machine-readable reference is an [OpenAPI 3.1](https://www.openapis.org/) spec at [`openapi.yaml`](./openapi.yaml), served as JSON at `GET /openapi.json` and as interactive docs at `GET /docs` (`npm run dev` or `npm start`, then open `http://localhost:3001/docs`). A test keeps it in sync with the actual routes — the build fails if either drifts from the other.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | Server health, uptime, contract info, RPC cache statistics |
| `GET` | `/ready` | Readiness probe — `200` only when both the Soroban RPC endpoint and the indexer db answer a live check, `503` with the failing one named otherwise |
| `GET` | `/api/events` | List events — all of them, or one page with `?limit=` / `?offset=` (see [Pagination](#pagination)); supports `?sort=date` or `?sort=goal` |
| `GET` | `/api/events/count` | Total number of events |
| `GET` | `/api/events/:id` | Single event by ID |
| `GET` | `/api/events/:id/status` | Event status only |
| `GET` | `/api/events/:id/organizer` | Organizer address |
| `GET` | `/api/events/:id/balance` | Escrow balance, funding goal, and total released |
| `GET` | `/api/events/:id/tiers` | All ticket tiers |
| `GET` | `/api/events/:id/budget-released-total` | The sum of `released` across all of an event's budget lines, as a string in stroops |
| `GET` | `/api/events/:id/sponsorships` | Sponsorships — all of them (up to 50), or one page with `?limit=` / `?offset=` |
| `GET` | `/api/events/:id/payouts` | All payouts released from escrow, with the budget line each was released against, memos, and the receipt hash/URI once one is attached (both `null` until then) |
| `GET` | `/api/events/:id/receipts` | Only the payouts a receipt has already been attached to (a subset of `/payouts`), in payout-id order — no client-side filtering for a non-null `receipt_hash` needed |
| `GET` | `/api/events/:id/budget-lines` | An event's published budget: recipient, amount, purpose, and how much has been released against each line; a removed line never appears here |
| `GET` | `/api/events/:id/budget-total` | The sum of every active budget line's amount (removed lines excluded), as a string in stroops |
| `GET` | `/api/events/:id/refunds` | All ticket and sponsorship refunds for a cancelled event, newest first, with `total_refunded` — read from the [indexer](#indexer), not the chain directly |
| `GET` | `/api/events/:id/ticket-count` | Total tickets sold |
| `GET` | `/api/events/:id/tickets/:ticketId` | Single ticket |
| `GET` | `/api/events/:id/tickets/:ticketId/owner-history` | Every transfer of one ticket, oldest first (`from`, `to`, `ledger`, `timestamp`, `tx_hash`) — read from the [indexer](#indexer), since the contract only knows the current owner |
| `GET` | `/api/events/:id/tickets?owner=` | Every ticket that address has ever held for this event — all of them (up to 50), or one page with `?limit=`/`?offset=`; avoids scanning every ticket to find what one wallet holds |
| `GET` | `/api/addresses/:address/activity` | Everything an address has done — events organized, sponsorships, tickets, payouts received, refunds — **paginated with shared `?limit=` / `?offset=` values** (the same limit/offset is applied to all 5 sections, not independently); read from the [indexer](#indexer), not the chain directly |
| `GET` | `/api/addresses/:address/payouts-received-total` | Total amount an address has received across all events, summed from the [indexer](#indexer) |
| `GET` | `/api/addresses/:address/organizer-stats` | An organizer's on-chain track record — events created/ended/cancelled, total raised/released/refunded — read straight from the contract, not the indexer |
| `GET` | `/api/addresses/:address/organizer-events` | Event IDs an organizer has ever created, oldest first, one page (up to 50) with `?limit=`/`?offset=` |
| `GET` | `/api/activity` | Platform-wide feed of events created, sponsorships, ticket sales, payouts, refunds, and ticket transfers, newest first, paginated with `?limit=`/`?offset=`, optionally restricted with `?type=` (one or more of the seven feed types, comma-separated, e.g. `?type=sponsored,funds_released`) and/or one event with `?event_id=`; read from the [indexer](#indexer), not the chain directly |
| `GET` | `/api/stats` | Platform-wide totals — event count from the contract, total sponsored/ticket sales/released/refunded summed from the [indexer](#indexer) |

All write operations (buy ticket, sponsor, create event) happen directly on-chain through the contract — not through this API.

### Pagination

`GET /api/events` returns a plain array of every event by default. Send `limit`, `offset`, or both to get a page instead:

```
GET /api/events?limit=5&offset=10
```

```json
{ "data": [ /* up to 5 events */ ], "total": 42, "limit": 5, "offset": 10 }
```

- `limit` is 1–100 (default 20); `offset` is 0 or more (default 0). Anything else returns `400`.
- Events are ordered by id. A page fetches only its own events from the contract, so a page of 5 costs 5 RPC reads, not one per event on the contract.
- `?sort=` needs every event to sort, so a sorted page still reads them all and slices afterwards. Indexing contract events into a database is the long-term fix for that.

> **Scaling note:** without `limit`/`offset`, `GET /api/events` fetches **every** event from the contract on each request, one RPC simulation per event. Its cost and latency grow with the number of events, so it does not scale indefinitely. It also has a stricter rate limit than other routes (10 requests per minute per client). Send `?limit=`/`?offset=` for anything beyond a small deployment.

`GET /api/events/:id/sponsorships` works the same way, but its `limit` is capped at **50** to match the contract's own page size (`MAX_SPONSORSHIP_PAGE`) — the contract's `get_sponsorships` never returns more than 50 per call, however large a `limit` the API is asked for. Without `limit`/`offset`, the bare array is therefore only complete for events with 50 sponsorships or fewer (every seeded event today); a busier event needs explicit paging to see the rest.

`GET /api/addresses/:address/activity` returns five sections at once (`organized`, `sponsorships`, `tickets`, `payouts_received`, `refunds`). The shared `?limit=`/`?offset=` pages all five sections identically, exactly as before. To page one section differently from the rest — more sponsorships, fewer tickets — send that section's own override:

```
GET /api/addresses/:address/activity?sponsorships_limit=50&tickets_limit=3
```

- Sections without an override keep the shared `limit`/`offset`, so existing clients see no change.
- Section-specific parameters follow the same rules as the shared ones (`limit` 1–100, `offset` ≥ 0); anything invalid returns `400`, as does a `*_limit`/`*_offset` parameter naming a section that doesn't exist (a typo like `?sponsorship_limit=` fails loudly instead of silently paging nothing).
- An offset past the end returns an empty `data` array, not an error.

### Feed event types

Every entry in `GET /api/activity` carries one of these seven `type` values, and `?type=` accepts any of them (comma-separated for several). This list is the single reference for them.

| `type` | When it applies | `address` is | Also carries |
|--------|-----------------|--------------|--------------|
| `event_created` | An organizer created an event | the organizer | — |
| `sponsored` | A sponsor contributed to an event | the sponsor | `amount` |
| `ticket_purchased` | A ticket was bought | the buyer | `amount` (the price), `ticket_id` |
| `funds_released` | Escrow funds were released to a budget line's recipient | the recipient | `amount` |
| `ticket_refunded` | A ticket was refunded | the ticket owner | `amount`, `ticket_id` |
| `sponsorship_refunded` | A sponsorship was refunded | the sponsor | `amount` |
| `ticket_transferred` | A ticket changed hands | the recipient (the new owner, `to`) | `ticket_id` |

`GET /api/addresses/:address/activity` covers the same categories as sections instead of a `type` field: `organized` is `event_created`, `sponsorships` is `sponsored`, `tickets` is `ticket_purchased`, `payouts_received` is `funds_released`, and `refunds` holds both refund types (marked `ticket` or `sponsorship`).

### Error responses

Errors are always JSON: `{ "error": "<message>" }`, plus `code` when the contract returned a [contract error code](https://github.com/inowo-labs/inowo-Contract#errors).

| Status | When |
|--------|------|
| `400` | Invalid path parameter, or the contract rejected the call (body includes `code`) |
| `404` | Event or ticket does not exist (contract codes `3` / `4`), or unknown route |
| `429` | Rate limit exceeded |
| `500` | Unexpected error — details are logged server-side, never returned |
| `502` | The Soroban RPC endpoint could not be reached |
| `504` | The Soroban RPC call timed out |

If the Soroban RPC upstream is degraded or down, follow
[docs/INCIDENT_RPC_DOWN.md](./docs/INCIDENT_RPC_DOWN.md) — confirming the
cause via `/health` and `/ready`, what to tell users, and switching to a
backup RPC endpoint (`STELLAR_RPC_URL_FALLBACK`). Every response also carries
an `X-Request-Id` header matching the `req=` field on that request's log
lines, for correlating a reported response to its logs.

## Open for contributors

How to set up, work test-first, and — most importantly — record observable API
changes in the changelog: see [CONTRIBUTING.md](./CONTRIBUTING.md), with the
change history itself in [CHANGELOG.md](./CHANGELOG.md).

| Feature | Difficulty | Issue |
|---------|------------|-------|
| Refund history endpoint for cancelled events, built on the indexer | Medium | [#43](https://github.com/inowo-labs/inowo-api/issues/43) |
| Activity endpoint for a Stellar address, built on the indexer | Medium | [#47](https://github.com/inowo-labs/inowo-api/issues/47) |
| Filter `GET /api/events` by status | Easy | [#23](https://github.com/inowo-labs/inowo-api/issues/23) |
| Remove outdated `@types` packages | Easy | [#46](https://github.com/inowo-labs/inowo-api/issues/46) |

See the [Issues](https://github.com/inowo-labs/inowo-api/issues) tab for scoped tasks.

## Related repos

- [inowo-Contract](https://github.com/inowo-labs/inowo-Contract) — Soroban smart contract (Rust)
- [inowo-app](https://github.com/inowo-labs/inowo-app) — web frontend (Next.js)

## License

[MIT](./LICENSE)
