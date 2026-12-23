# Contributing to Inowo API

Thanks for helping out. Most tasks here start as a scoped issue in the
[Issues](https://github.com/inowo-labs/inowo-api/issues) tab — pick one
unassigned issue and keep your change to its stated requirements where you can.

## Getting set up

```bash
npm install
cp .env.example .env      # fill in your values
npm run dev               # http://localhost:3001
```

## Workflow

1. Branch from `main`. Name it after the issue, e.g.
   `feat/event-receipts-endpoint` or `test/limiter-scope`.
2. Work test-first where the issue calls for it: write the failing test, check
   it fails for the right reason, then make it pass.
3. Keep `openapi.yaml` and the endpoint table in `README.md` in sync with any
   route you add or change — a test fails the build if `openapi.yaml` drifts
   from the routes the app actually registers.
4. Before opening a PR, run:

```bash
npm run format:check  # eslint over src, tests and the eslint config
npm run typecheck   # tsc --noEmit over src and tests
npm test           # vitest run — RPC is mocked, no network needed
npm run build
```

5. Reference the issue number in your PR description (e.g. "Closes #184").

## Review expectations

- **One issue per PR.** If a change needs a second issue's worth of work
  (a route plus its indexer backfill, say), that second piece gets its own
  issue and its own PR — reviewers can then verify each requirement in
  isolation.
- **Tests reviewed first.** Reviewers read the test before the
  implementation: if the test doesn't fail for the reason the issue
  describes, the PR isn't done even when it's green.
- **Docs stay in sync.** A change to observable behaviour is expected to
  carry its `openapi.yaml`, README, and `CHANGELOG.md` updates in the same
  PR, as described above — that's part of review, not follow-up work.

## Keeping the changelog

Every change a consumer of this API can observe is recorded in
[CHANGELOG.md](./CHANGELOG.md), which follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/):

- **While you work**, add your entry under `## [Unreleased]` — in the
  `Added`, `Changed`, or `Breaking changes` subsection — in the same PR as the
  change itself. A change that isn't in the changelog isn't done.
- **Mark anything breaking** — a changed response shape, status code, or the
  meaning of a query parameter (for example, an endpoint becoming paginated) —
  under `Breaking changes`, spelled out concretely enough that a client author
  can act on it without reading the diff.
- **At release time**, the maintainer cutting the release renames
  `[Unreleased]` to the new version and date, and starts a fresh empty
  `[Unreleased]` section above it.

## Code conventions

- TypeScript strict mode; comments explain *why*, not what.
- Amounts that can exceed JavaScript's safe integer range are serialized as
  strings, never numbers.
- Errors are always JSON: `{ "error": "..." }`, with `code` added when the
  error came from the contract — never leak RPC diagnostics into a response.
