# Peer Groups

## Schema
- `symbols`
  - reused as the canonical ticker table
  - extended with `shares_outstanding` for optional market-cap derivation
- `peer_groups`
  - durable metadata for self-managed peer collections
- `ticker_peer_groups`
  - normalized ticker-to-group memberships with provenance and confidence

## Indexes
- `symbols(ticker COLLATE NOCASE)`
- `symbols(name COLLATE NOCASE)`
- `peer_groups(slug)`
- `peer_groups(name COLLATE NOCASE)`
- `peer_groups(group_type, is_active, priority DESC, name)`
- `ticker_peer_groups(peer_group_id, ticker)`
- `ticker_peer_groups(ticker, peer_group_id)`

These keep common D1 reads bounded for:
- exact/prefix ticker lookup
- company-name search
- group member lookup
- ticker-to-membership lookup

Broad `company name contains` searches still scale with more rows read because wildcard contains matching is less index-friendly. The directory endpoint mitigates this with pagination and by returning only lightweight relational columns.

## Source Of Truth
- Finnhub and FMP are seed sources only.
- After import, D1 is the source of truth.
- Manual edits inside `/admin` own the live peer memberships.
- There is no recurring peer sync job and no runtime peer-membership dependency on Finnhub or FMP.

## Manual assignment

The authenticated membership POST checks the group and looks up the exact ticker in D1, including the dot and hyphen spellings of US class A and B shares. The stored key wins when the match is unique. An active stock, equity or eligible `us_equity` can be assigned without a provider request or any change to its symbol row. A ticker-only display name is valid. For a class share the exchange must also be known. Inactive, deactivated, conflicting or unsupported listings require review in the symbol directory.

Only a missing listing triggers a bounded Alpaca paper asset lookup. Yahoo can corroborate an asset-specific absence. A quote alone cannot establish active status. An inconclusive response returns 503. A confirmed unknown ticker and a missing group have distinct 404 codes. The separate admin ticker metadata endpoint continues to request live data.

The Worker batches registration when needed, membership and audit in D1. Repeating a successful request leaves one membership and records each successful admin action. A seed cannot demote a manual assignment. The peer pages opt into `us_equity` through `includeUsEquity=1` on directory reads. Other directory clients retain their existing results.

### Local regression checks

- `npm run test -w worker -- test/peer test/provider-usage` runs the Worker and SQLite checks.
- `npm run test -w web` includes the client contract and partial failure checks.
- `npm run test:peer-membership` builds both workspaces and runs Chrome against loopback Next and Miniflare on ports 3099 and 8799. Run in a clean checkout with workspace dependencies installed and Chrome available, or set `CHROME_PATH` to its executable. The command uses a temporary in-memory D1 database, randomly generated test credentials and simulated outbound failures. It replaces the local web build with a test build pointing to loopback. Rebuild before using that output elsewhere.

## Seed / Import Workflow
- Admin can trigger a seed import for a ticker from the Peer Groups admin panel.
- Admin can also trigger batch bootstrap imports, or use the local `npm run bootstrap:peers -w worker` script to keep seeding in repeated batches.
- The worker:
  - fetches peer candidates from Finnhub and FMP
  - normalizes and deduplicates symbols
  - upserts ticker metadata into `symbols`
  - stores `shares_outstanding` when already known or when fetched for the root ticker
  - creates or reuses a deterministic group like `<ticker>-fundamental-peers`
  - upserts memberships into `ticker_peer_groups`
- Batch bootstrap defaults to a low-call mode:
  - `finnhub` provider mode by default for throughput
  - no per-peer profile enrichment unless explicitly enabled
  - this keeps external calls close to one peer lookup per root ticker instead of one lookup per peer member
- Provenance values:
  - `fmp_seed`
  - `finnhub_seed`
  - `system` when multiple seed sources agree
  - `manual` for admin-edited memberships

## Runtime Metrics Strategy
- Runtime metrics come from the shared TradingView Screener provider path.
- `/peer-groups` does not preload metrics on initial page load.
- Metrics are fetched only after a ticker is searched or selected.
- Returned fields:
  - `price`
  - `change1d`
  - `avgVolume`
  - `marketCap`
  - `asOf`
  - `source`
- `marketCap` is requested as `market_cap_basic`.
- `avgVolume` is requested as `average_volume_30d_calc`.
- No runtime metric snapshots are stored in D1.

## /peer-groups Flow
- Initial page load:
  - fetches only D1-backed directory rows and peer-group filters
  - defaults to showing seeded peer-group tickers, not every equity in `symbols`
  - no charts
  - no runtime metrics
- Search/select:
  - loads ticker detail from D1
  - loads runtime metrics from Alpaca
  - renders a multi-chart grid for the selected ticker and the active peer group

## /alerts Multi Grid Reuse
- The peer-groups chart experience reuses the same chart stack as `/alerts`.
- A shared `TickerMultiGrid` component was extracted from the `/alerts` Multi Grid pattern.
- Both `/alerts` and `/peer-groups` use:
  - `TradingViewWidget`
  - the same card/grid layout
  - the same fullscreen behavior
  - the same small-chart presentation pattern

## Admin Workflow
- `/admin` now includes a Peer Groups panel for:
  - create/edit/delete peer groups
  - search tickers
  - inspect a ticker’s memberships
  - add/remove group members
  - trigger one-time peer seeding

## Future Extension Points
- technical peer groups
- blended ranking/scoring models
- more explicit peer confidence weighting
- richer seeded fundamental metadata if needed later
