# partner-feed-ingest

Loads partner product feeds into Postgres (Supabase-compatible schema) so that the same feed can be run any number of times, a broken feed cannot empty the catalog, and the public key can only read what is on sale.

Tests run against a real Postgres engine ([PGlite](https://pglite.dev)), including the row-level security checks, with no database server to install.

```
npm ci
npm test
```

## What it does

- `sql/001_schema.sql` — `partners`, `products`, `feed_runs`; row-level security on all three; the public roles may only `select` available products.
- `src/ingest.js` — `ingestFeed(db, partnerId, rows)`: validates each row, collapses duplicate ids, upserts only rows whose content changed, marks products missing from the feed as unavailable, records the run. One transaction.
- `src/google-merchant.js` — reads a Google Merchant Center XML feed (the format most shops already export) into rows for `ingestFeed`.
- `REVIEW_CHECKLIST.md` — what I check first in a Supabase backend built with an AI assistant, each item tied to a test here.

## Guarantees, each covered by a test

| Guarantee | Test |
|---|---|
| Same feed twice: second run changes nothing, `updated_at` included | `the same feed twice changes nothing the second time` |
| A changed price updates exactly that row | `a price change updates exactly one row` |
| Duplicate ids in one feed: last wins, counted | `duplicate ids inside one feed…` |
| Bad rows are rejected with a reason; good rows still load | `bad rows are rejected with a reason…` |
| Product gone from a full feed becomes unavailable and comes back later | `a product missing from a full feed…` |
| Empty or truncated feed deactivates nothing; run is flagged `needs_review` | `a truncated feed does not wipe the catalog…` |
| One partner's feed never touches another partner's rows | `one partner feed never touches another…` |
| Failure mid-run rolls everything back | `a failure in the middle rolls the whole run back` |
| Public key reads only available products, cannot write, cannot read logs | `public key: sees only available products…` |

## Limits

- Rows are upserted one statement at a time. Fine for feeds of a few thousand products; a batch `unnest` upsert is the next step for larger ones.
- The 50 % threshold for distrusting a short feed is one constant (`MIN_FEED_SHARE`); a per-partner setting belongs in `partners`.
- The Google Merchant reader covers `id`, `title`, `link`, `price`, `sale_price`, `availability`. Variants and shipping are not read.

Built by Andrii Marchuk, working in a pair with an AI assistant (Claude Code): every change has to pass the tests above. MIT.
