# partner-feed-ingest

Loads partner product feeds into Postgres (Supabase-compatible schema) so that the same feed can be run any number of times, a feed that suddenly loses more than half of the live catalog deactivates nothing, and the public key can only read what is on sale.

Tests run against a real Postgres engine ([PGlite](https://pglite.dev)), including the row-level security checks, with no database server to install.

```
npm ci
npm test
```

## What it does

- `sql/001_schema.sql` — `partners`, `products`, `feed_runs`; row-level security on all three; the public roles may only `select` available products.
- `src/ingest.js` — `ingestFeed(db, partnerId, rows)`: validates each row, collapses duplicate ids, upserts only rows whose content changed, marks products missing from the feed as unavailable, records the run. One transaction.
- `src/google-merchant.js` — reads a Google Merchant Center XML feed (the format most shops already export) into rows for `ingestFeed`.
- `REVIEW_CHECKLIST.md` — what I check first in a Supabase backend built with an AI assistant, the items that can be tested in this repo point to the test; three are marked as not testable here.

## Guarantees, each covered by a test

| Guarantee | Test |
|---|---|
| Same feed twice: second run changes nothing, `updated_at` included | `the same feed twice changes nothing the second time` |
| A changed price updates exactly that row | `a price change updates exactly one row` |
| Duplicate ids in one feed: last wins, counted | `duplicate ids inside one feed…` |
| Bad rows are rejected with a reason; good rows still load | `bad rows are rejected with a reason…` |
| Product gone from a full feed becomes unavailable and comes back later | `a product missing from a full feed…` |
| A feed with fewer than half of the live products deactivates nothing; run is flagged `needs_review`. A smaller loss (say 40 %) is treated as real and applied | `a truncated feed does not wipe the catalog…` |
| A sell-out is not a broken feed: out-of-stock rows become unavailable, run stays `ok` | `a big sell-out is not a broken feed…` |
| A row that cannot be read is rejected, and the product it names keeps its stored version on sale | `a row that turns unreadable keeps the stored product…` |
| `12,50`, `1,250.00` and `1.250,00` are read correctly, down to the stored cents | `thousands and decimal marks…`, `a price stored through the database…` |
| Swiss `1'250.50` and French `1 250,50` (also with a no-break or narrow no-break space) are read as 1250.50; an apostrophe outside groups of three digits is refused | `Swiss and French grouping…`, `an apostrophe that is not a thousands group…`, `a Swiss price stored through the database…` |
| One partner's feed never touches another partner's rows | `one partner feed never touches another…` |
| Failure mid-run rolls everything back | `a failure in the middle rolls the whole run back` |
| Public key reads only available products, cannot write, cannot read logs | `public key: sees only available products…` |

## Limits

- A lone dot followed by three digits (`1.250`) is read as 1.25, the way JSON and Google Merchant write decimals. A partner who uses the dot as a thousands mark without decimals needs a per-partner setting.
- Tested on the Postgres engine with Supabase's role names created by hand. Not yet run against a Supabase project: auth, the Supabase CLI and its migration flow are outside this repo.
- The feed reader uses pattern matching, not a full XML parser. It reads the flat Google Merchant format and refuses DOCTYPE/ENTITY; a streaming parser is the right tool once feeds reach tens of megabytes.
- Rows are upserted one statement at a time. Fine for feeds of a few thousand products; a batch `unnest` upsert is the next step for larger ones.
- The 50 % threshold for distrusting a short feed is one constant (`MIN_FEED_SHARE`); a per-partner setting belongs in `partners`.
- The Google Merchant reader covers `id`, `title`, `link`, `price`, `sale_price`, `availability`. Variants and shipping are not read.

Built by Andrii Marchuk, working in a pair with an AI assistant (Claude Code): every change has to pass the tests above. MIT.
