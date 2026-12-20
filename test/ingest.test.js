import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { ingestFeed, validateRow, parseAmount } from '../src/ingest.js';

const SCHEMA = await readFile(new URL('../sql/001_schema.sql', import.meta.url), 'utf8');
const PARTNER = 1;

async function freshDb() {
  const db = new PGlite();
  // Supabase ships these roles; a bare Postgres does not.
  await db.exec('create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;');
  await db.exec(SCHEMA);
  await db.exec("insert into partners (id, name) values (1, 'Partner One'), (2, 'Partner Two')");
  return db;
}

function item(id, overrides = {}) {
  return { id: `sku-${id}`, title: `Item ${id}`, price: 10 + id, currency: 'EUR', url: `https://shop.example/p/${id}`, ...overrides };
}

const feedOf = (n) => Array.from({ length: n }, (_, i) => item(i + 1));

async function snapshot(db) {
  const res = await db.query('select partner_id, external_id, title, price_cents, available, updated_at from products order by 1, 2');
  return JSON.stringify(res.rows);
}

test('first run inserts every valid row', async () => {
  const db = await freshDb();
  const r = await ingestFeed(db, PARTNER, feedOf(4));
  assert.deepEqual([r.inserted, r.updated, r.unchanged, r.deactivated, r.status], [4, 0, 0, 0, 'ok']);
});

test('the same feed twice changes nothing the second time', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(4));
  const before = await snapshot(db);
  const r = await ingestFeed(db, PARTNER, feedOf(4));
  assert.deepEqual([r.inserted, r.updated, r.unchanged], [0, 0, 4]);
  assert.equal(await snapshot(db), before, 'rows, including updated_at, must be byte-identical');
});

test('a price change updates exactly one row', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(4));
  const feed = feedOf(4);
  feed[2] = item(3, { price: 99.9 });
  const r = await ingestFeed(db, PARTNER, feed);
  assert.deepEqual([r.inserted, r.updated, r.unchanged], [0, 1, 3]);
  const row = await db.query("select price_cents from products where external_id = 'sku-3'");
  assert.equal(row.rows[0].price_cents, 9990);
});

test('duplicate ids inside one feed: last one wins and is counted', async () => {
  const db = await freshDb();
  const r = await ingestFeed(db, PARTNER, [item(1), item(2), item(1, { title: 'Item 1 (new)' })]);
  assert.deepEqual([r.inserted, r.duplicates], [2, 1]);
  const row = await db.query("select title from products where external_id = 'sku-1'");
  assert.equal(row.rows[0].title, 'Item 1 (new)');
});

test('bad rows are rejected with a reason and do not block good rows', async () => {
  const db = await freshDb();
  const feed = [item(1), item(2, { price: 'free' }), item(3, { currency: 'euro' }), { title: 'no id' }, item(5, { url: 'javascript:alert(1)' }), null];
  const r = await ingestFeed(db, PARTNER, feed);
  assert.equal(r.inserted, 1);
  assert.deepEqual(r.rejected.map((x) => x.reason), ['bad price', 'bad currency', 'missing id', 'bad url', 'not an object']);
  const run = await db.query('select rejected, received from feed_runs where id = $1', [r.runId]);
  assert.deepEqual(run.rows[0], { rejected: 5, received: 6 });
});

test('price given as "12,50" is read as 1250 cents', () => {
  assert.equal(validateRow(item(1, { price: '12,50' })).row.priceCents, 1250);
});

test('thousands and decimal marks: 1,250.00 and 1.250,00 are both 1250; 1,250 is 1250; 0.5 is 0.5', () => {
  assert.deepEqual(['1,250.00', '1.250,00', '1,250', '0.5', '1.234.567', '12.5', 'free'].map(parseAmount), [1250, 1250, 1250, 0.5, 1234567, 12.5, NaN]);
});

test('Swiss and French grouping: 1\'250.50, 1’250.50, 1 250,50 with a normal, no-break or narrow no-break space are all 1250.5', () => {
  const inputs = ["1'250.50", '1\u2019250.50', '1 250,50', '1\u00A0250,50', '1\u202F250,50', "12'345'678.90"];
  assert.deepEqual(inputs.map(parseAmount), [1250.5, 1250.5, 1250.5, 1250.5, 1250.5, 12345678.9]);
});

test('an apostrophe that is not a thousands group is refused, not guessed', () => {
  assert.deepEqual(["12'5", "1'25.00", "'125", "1''250"].map(parseAmount), [NaN, NaN, NaN, NaN]);
});

test('a Swiss price stored through the database: "1\'250.50" lands as 125050 cents', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, [item(1, { price: "1'250.50" })]);
  const row = await db.query("select price_cents from products where external_id = 'sku-1'");
  assert.equal(row.rows[0].price_cents, 125050);
});

test('a price stored through the database: "1.250,00" lands as 125000 cents', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, [item(1, { price: '1.250,00' })]);
  const row = await db.query("select price_cents from products where external_id = 'sku-1'");
  assert.equal(row.rows[0].price_cents, 125000);
});

test('a big sell-out is not a broken feed: out-of-stock rows go unavailable and the run stays ok', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(10));
  const feed = feedOf(10).map((row, i) => (i < 8 ? { ...row, available: false } : row));
  const r = await ingestFeed(db, PARTNER, feed);
  assert.deepEqual([r.status, r.updated, r.deactivated], ['ok', 8, 0]);
  const live = await db.query('select count(*)::int as n from products where available');
  assert.equal(live.rows[0].n, 2);
  const again = await ingestFeed(db, PARTNER, feed);
  assert.deepEqual([again.status, again.updated, again.unchanged], ['ok', 0, 10]);
});

test('a row that turns unreadable keeps the stored product on sale instead of switching it off', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(4));
  const feed = feedOf(4);
  feed[1] = item(2, { price: 'ask us' });
  const r = await ingestFeed(db, PARTNER, feed);
  assert.deepEqual([r.rejected.length, r.deactivated, r.unchanged], [1, 0, 3]);
  const row = await db.query("select available, price_cents from products where external_id = 'sku-2'");
  assert.deepEqual(row.rows[0], { available: true, price_cents: 1200 });
});

test('unreadable rows cannot vouch for a feed: 2 good rows plus 8 broken ones against 10 live products is flagged', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(10));
  const feed = feedOf(10).map((row, i) => (i < 2 ? row : { ...row, price: 'n/a' }));
  const r = await ingestFeed(db, PARTNER, feed);
  assert.deepEqual([r.status, r.deactivated, r.rejected.length], ['needs_review', 0, 8]);
});

test('an unreadable row that says out of stock takes the stored product off sale', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(4));
  const feed = feedOf(4);
  feed[1] = item(2, { price: 'n/a', available: false });
  const r = await ingestFeed(db, PARTNER, feed);
  assert.deepEqual([r.status, r.deactivated], ['ok', 1]);
  const row = await db.query("select available from products where external_id = 'sku-2'");
  assert.equal(row.rows[0].available, false);
});

test('a product missing from a full feed becomes unavailable, and returns when it reappears', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(4));
  const r = await ingestFeed(db, PARTNER, feedOf(3));
  assert.equal(r.deactivated, 1);
  const back = await ingestFeed(db, PARTNER, feedOf(4));
  assert.deepEqual([back.inserted, back.updated], [0, 1]);
  const live = await db.query('select count(*)::int as n from products where available');
  assert.equal(live.rows[0].n, 4);
});

test('a truncated feed does not wipe the catalog; the run is flagged for review', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(10));
  for (const broken of [[], feedOf(2)]) {
    const r = await ingestFeed(db, PARTNER, broken);
    assert.equal(r.status, 'needs_review');
    assert.equal(r.deactivated, 0);
    const live = await db.query('select count(*)::int as n from products where available');
    assert.equal(live.rows[0].n, 10);
  }
});

test('one partner feed never touches another partner\'s products', async () => {
  const db = await freshDb();
  await ingestFeed(db, 2, feedOf(3));
  await ingestFeed(db, PARTNER, feedOf(4));
  await ingestFeed(db, PARTNER, feedOf(3));
  const other = await db.query('select count(*)::int as n from products where partner_id = 2 and available');
  assert.equal(other.rows[0].n, 3);
});

test('a failure in the middle rolls the whole run back', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(2));
  const before = await snapshot(db);
  const tooBig = item(9, { price: 1e12 }); // passes validation, overflows the integer column
  await assert.rejects(ingestFeed(db, PARTNER, [item(1, { price: 500 }), tooBig]));
  assert.equal(await snapshot(db), before);
  const runs = await db.query('select count(*)::int as n from feed_runs');
  assert.equal(runs.rows[0].n, 1, 'the failed run must leave no feed_runs row');
});

test('public key: sees only available products, cannot write, cannot read run logs', async () => {
  const db = await freshDb();
  await ingestFeed(db, PARTNER, feedOf(4));
  await ingestFeed(db, PARTNER, feedOf(3));
  await db.exec('set role anon');
  try {
    const seen = await db.query('select external_id from products order by 1');
    assert.deepEqual(seen.rows.map((r) => r.external_id), ['sku-1', 'sku-2', 'sku-3']);
    await assert.rejects(db.query("update products set price_cents = 1 where external_id = 'sku-1'"), /permission denied/);
    await assert.rejects(db.query("delete from products"), /permission denied/);
    await assert.rejects(db.query('select * from feed_runs'), /permission denied/);
  } finally {
    await db.exec('reset role');
  }
});
