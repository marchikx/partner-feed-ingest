# Reviewing an AI-built Supabase backend: what I check first

Code written quickly with an AI assistant usually works on the happy path. These are the places where it tends to be wrong, in the order I check them. Each line that applies to feed ingestion points to the test in this repo that proves the check.

| # | Check | How it fails in practice | Test here |
|---|---|---|---|
| 1 | Row-level security is **enabled** on every table the public key can reach, and each policy names the role | A table created in a later migration ships without RLS and is readable by anyone holding the public key | `public key: sees only available products…` |
| 2 | The public key cannot write | A broad `for all using (true)` policy left from prototyping | same test (`update`, `delete` are denied) |
| 3 | Internal tables (run logs, partner config) have no grant to `anon` | Logs leak partner names and volumes | same test (`feed_runs` denied) |
| 4 | Re-running a job changes nothing | `upsert` rewrites every row and bumps `updated_at`, so every sync looks like a full catalog change and triggers downstream work | `the same feed twice changes nothing…` |
| 5 | A feed that loses more than half of the catalog deletes nothing, and a sell-out is not mistaken for a broken feed | "Remove what is not in the feed" runs on a partner outage and the app goes empty | `a truncated feed does not wipe the catalog…`, `a big sell-out is not a broken feed…` |
| 6 | One partner's job is scoped to that partner | A missing `where partner_id = …` deactivates other partners' products | `one partner feed never touches another…` |
| 7 | Bad rows are counted and explained, not dropped silently and not fatal | One malformed price aborts the import, or 30 % of rows vanish with no trace | `bad rows are rejected with a reason…` |
| 8 | The whole run is one transaction | A crash halfway leaves half-updated prices | `a failure in the middle rolls the whole run back` |
| 9 | Money is stored as integer cents with a currency | `float` prices drift; `"12,50"` from a European partner becomes `12` | `thousands and decimal marks…`, `a price stored through the database…` |
| 10 | The service-role key exists only in the job's environment | It is committed, or shipped inside the mobile bundle | not testable here: grep the repo and the built app |
| 11 | Migrations are the only way the schema changes | Tables edited in the dashboard, so staging and production differ | not testable here: diff `supabase db dump` against migrations |
| 12 | Every query used by the app has an index that matches it | Fine with 200 beta users, slow at launch | not testable here: `explain analyze` on the top queries |
