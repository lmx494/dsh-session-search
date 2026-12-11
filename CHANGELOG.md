# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.3.3] — 2026-12-11

### Security
- **Admission is fail-closed, and results are scoped to the caller.** Two gates, no weaker fallback:
  - **Admission** (`lib/trust.js`): the route only goes through the host's `connection.admit`, which
    also yields the caller's identity. No `connection` service → 403; host check throws or returns no
    verdict → 503; an older host that only exposes `requestRejection` (pass/fail, no identity) → 503;
    gate not built yet → 503. The replicated Host/Origin fence is gone.
  - **Scope** (`lib/scope.js`, new): the visible set comes from the host's
    `remoteAccess.snapshotFor(principal)` — the same policy the host's own session and workspace
    controllers use. `owner` (and any snapshot with `owner: true`) sees every session; any other
    principal sees only sessions explicitly granted, plus the workspace dimension: a session that
    belongs to a resolvable workspace must have that workspace granted too. `allows()` is
    deliberately not called — it reads `ctx.invocation`, which is undefined in a plain HTTP handler,
    so it would return true for everything.
  - Fail-closed: no identity → 403; host exposes no `remoteAccess` → 403; snapshot throws or is not
    an object → 503; scope resolver not built yet → 503. There is no "show everything" fallback.
  - Out-of-scope sessions are skipped **before their bodies are read**: the granted id set is passed
    to the search worker as `only`, and `Store.search()` skips non-matching sessions before
    decompressing anything; the workspace dimension is applied on the main thread afterwards.
- Requires DSH ≥ 0.2.3 (`connection.admit` reports identity).

### Changed
- `lib/client.js` shows the server-side refusal message in the result list, so a rejected request no
  longer looks like "no hits".
- `npm test` now also runs `test/scope.mjs` (9 + 11 + 12 offline tests, no network).

## [0.3.2] — 2026-12-07

### Changed
- npm scope corrected from `@lmx494` to `@lmxzsa`. The GitHub account is `lmx494` but the
  npm account is `lmxzsa`, and the `@lmx494` scope does not exist on the registry — publishing
  it failed with `E404 Scope not found`. `@lmxzsa` is the same scope already used by
  `dsh-memory-domains` and `dsh-ai-review`. Updated in `package.json`, `cordis.patch.yml`,
  the client loader id (`lib/client.js`) and the README install command.
- The unscoped name `dsh-session-search` is taken on npm by another author (0.1.1), so the
  scoped name is the only option that keeps the repository name intact.

## [0.3.1] — 2026-12-07

### Added
- **Host admission check on every API route.** `/sessearch` is a long-prefix route and
  never reached the host's own `/api` fence, so the endpoint that returns *every session
  body* was reachable by any local process and by any same-origin page. The route now
  goes through the host's `connection.admit` (falling back to `requestRejection` on
  older hosts, and to a replicated fence when the host has no `connection` service):
  unauthenticated browser requests get 401, cross-origin ones 403, and a throwing host
  check fails closed with 503. See `lib/trust.js`. (Superseded in 0.3.3: the
  `requestRejection` fallback and the replicated fence are gone — admission now
  requires the host's `connection.admit`. See [0.3.3] above.)
- `engines.node` pinned to `>=22.15`, the first release carrying
  `zlib.zstdCompressSync`/`zstdDecompressSync`.

### Changed
- Package renamed from `@local/dsh-session-search` to `@lmx494/dsh-session-search`
  (`package.json`, `cordis.patch.yml`, client loader id) — the `@local` scope was a
  local-link placeholder and cannot be published.
- Version now matches the implementation (`0.3.0` → `0.3.1`).

### Fixed
- README no longer claims a on-disk cache under `_local/sessearch-cache/`: the index has
  lived in worker memory since 0.3.0, and no cache file was ever written.
- README now states the real scroll timings (500 ms / 1400 ms, two attempts) and the real
  response shape (no `sessions` field).

## [0.3.0]

### Fixed
- **The UI no longer freezes.** The server used to decompress and scan every session
  synchronously on the host's main thread (400 ms – 1.1 s per query), blocking the host
  event loop — the GUI froze and even the close button stopped responding. Decompression
  and searching now run in a worker thread (`lib/worker.js`) with the index held in
  worker memory and rebuilt incrementally as `size + mtime` change.
- The client no longer walks the whole document to find the matched line (tens of
  thousands of nodes, main thread frozen for seconds). It uses a `TreeWalker` over text
  nodes with a 6000-node budget and stops at the first hit.
- In-flight requests are aborted when the query changes.

## [0.2.0]

### Added
- Floating search overlay, opened with `Ctrl+Shift+F`.
- Entry buttons in the composer dock and the sidebar footer.
- Click a hit to switch to that session and scroll to the matched line.

## [0.1.0]

- First working version: server-side literal search over session logs, client overlay.
