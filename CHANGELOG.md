# Changelog

All notable changes to the public HTTP API of this project are documented in
this file. See [CONTRIBUTING.md](./CONTRIBUTING.md) for how and when to add
entries.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Request IDs: every response returns its request's ID as an `X-Request-Id`
  header, and every log line for that request (access log and error logs)
  ends with the same `req=<id>`, so a reported response maps straight to its
  log lines.
- `STELLAR_RPC_URL_FALLBACK` — an optional backup Soroban RPC endpoint,
  retried once when the primary simulation times out or cannot be reached;
  unset, the primary-only behavior is unchanged.
- Slow-RPC warnings: any RPC simulation taking at least `RPC_SLOW_MS`
  (default 3000ms) logs a warning even when it eventually succeeds, making
  slow-but-working upstream degradation visible before it fails outright.
- `docs/INCIDENT_RPC_DOWN.md` — an on-call runbook for a Soroban RPC
  upstream outage: confirming the cause via `/health` / `/ready` and logs,
  what to tell users, and switching to a backup RPC endpoint.
- `GET /ready` — an orchestration readiness probe distinct from `/health`: it
  makes one lightweight live call against the Soroban RPC endpoint and one read
  against the indexer db, returning `200` only when both answer and `503` with
  a `reason` naming whichever did not.
- Realistic `example` values across the OpenAPI spec's five highest-traffic
  routes (events list, single event, event balance, address activity, stats) —
  request parameters and response schemas now show concrete data in `/docs`.
- OpenAPI consistency tests: every amount-like response field references the
  shared `Stroops` schema, and every `id` / address-like parameter references
  the shared `EventId` / `StellarAddress` definitions, so the spec cannot
  drift into inline re-definitions.

- `LOG_FORMAT=json` — the request logger emits one parseable JSON object per
  request (`level`, `timestamp`, `method`, `path`, `status`, `durationMs`)
  for log aggregation; unset or any other value keeps the existing plain-text
  request line unchanged.
- `GET /api/events/:id/tickets/:ticketId/owner-history` — every transfer of one
  ticket, oldest first (`from`, `to`, `ledger`, `timestamp`, `tx_hash`), read
  from the indexer, so clients no longer decode `ticket_transferred` events
  by hand.
- `ticket_transferred` is a seventh `type` on `GET /api/activity`, so transfers
  appear in the platform-wide feed and `?type=ticket_transferred` filters to
  them. Each transfer's `address` is the recipient (the new owner); it carries
  `ticket_id` and no `amount`.
- `GET /api/events/:id/budget-total` — the sum of every active budget line's
  amount, with removed lines excluded, so clients no longer sum the
  `/budget-lines` array themselves.
- `GET /api/events/:id/receipts` — every payout of an event that has a receipt
  attached, in payout-id order, so clients no longer need to fetch every payout
  and filter client-side for a non-null `receipt_hash`.
- Per-section pagination on `GET /api/addresses/:address/activity`: alongside the
  shared `?limit=`/`?offset=`, each section accepts its own
  `?<section>_limit=`/`?<section>_offset=` (`organized`, `sponsorships`,
  `tickets`, `payouts_received`, `refunds`), falling back to the shared page
  when a section has no override. Shared-pagination behaviour is unchanged.
- This changelog itself, plus the documented process for keeping it current in
  [CONTRIBUTING.md](./CONTRIBUTING.md).
- `GET /api/events/:id/budget-released-total` — the sum of `released` across
  every budget line of an event, so clients no longer sum payouts or budget
  lines themselves.
- `?type=` on `GET /api/activity` restricts the feed to one or more of the six
  feed types (comma-separated or repeated); an unknown type returns `400`, and
  `total` counts only the matching entries.
- `?event_id=` on `GET /api/activity` restricts the feed to one event's
  entries and combines with `?type=`; a non-numeric id returns `400`.
- A single README reference for the six activity feed types, linked from both
  activity endpoints' OpenAPI descriptions.

### Changed

- `GET /api/events` without `?limit=` or `?offset=` now returns `400` when
  `event_count` exceeds `MAX_UNPAGINATED_EVENTS` (default `200`), requiring
  clients to paginate large event lists.

### Breaking changes

- None in this release. Going forward, any change that alters a response shape,
  status code, or the meaning of a query parameter is recorded here under
  "Breaking changes" *before* the release that ships it — the pagination change
  below is the kind of thing this section exists for.

## [1.0.0]

### Breaking changes (predating this changelog)

- `GET /api/events/:id/sponsorships` became paginated: the contract's
  `get_sponsorships` moved to a `(start, limit)` page of at most
  `MAX_SPONSORSHIP_PAGE` (50) entries, so the unpaginated (bare-array) response
  only covers an event's first 50 sponsorships; a busier event needs explicit
  `?limit=`/`?offset=` paging to see the rest.
