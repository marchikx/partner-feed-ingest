import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { parseGoogleMerchantFeed } from '../src/google-merchant.js';
import { ingestFeed } from '../src/ingest.js';

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Partner shop</title>
    <link>https://shop.example</link>
    <item>
      <g:id>A-1</g:id>
      <g:title><![CDATA[Mug "Blue" & saucer]]></g:title>
      <g:link>https://shop.example/p/a-1?ref=feed&amp;lang=fr</g:link>
      <g:price>15.00 EUR</g:price>
      <g:availability>in stock</g:availability>
    </item>
    <item>
      <g:id>A-2</g:id>
      <title>Teapot &amp; lid</title>
      <link>https://shop.example/p/a-2</link>
      <g:price>40,00 EUR</g:price>
      <g:sale_price>32,50 EUR</g:sale_price>
      <g:availability>in_stock</g:availability>
    </item>
    <item>
      <g:id>A-3</g:id>
      <g:title>Sold out plate</g:title>
      <g:link>https://shop.example/p/a-3</g:link>
      <g:price>9.00 EUR</g:price>
      <g:availability>out of stock</g:availability>
    </item>
    <item>
      <g:id>A-4</g:id>
      <g:title>No price spoon</g:title>
      <g:link>https://shop.example/p/a-4</g:link>
      <g:availability>in stock</g:availability>
    </item>
  </channel>
</rss>`;

test('reads ids, CDATA titles, entity-encoded links, and prefers the sale price', () => {
  const { rows, outOfStock } = parseGoogleMerchantFeed(FEED);
  assert.equal(outOfStock, 1);
  assert.deepEqual(rows[0], { id: 'A-1', title: 'Mug "Blue" & saucer', price: '15.00', currency: 'EUR', url: 'https://shop.example/p/a-1?ref=feed&lang=fr', available: true });
  assert.deepEqual(rows[1], { id: 'A-2', title: 'Teapot & lid', price: '32,50', currency: 'EUR', url: 'https://shop.example/p/a-2', available: true });
  assert.equal(rows.length, 4, 'the channel-level <title> and <link> are not items');
  assert.equal(rows[2].available, false);
});

test('a feed with a DOCTYPE or ENTITY declaration is refused', () => {
  assert.throws(() => parseGoogleMerchantFeed('<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel/></rss>'), /refused/);
});

test('end to end: a parsed feed loads, the priceless item is rejected with a reason', async () => {
  const db = new PGlite();
  await db.exec('create role anon nologin; create role authenticated nologin;');
  await db.exec(await readFile(new URL('../sql/001_schema.sql', import.meta.url), 'utf8'));
  await db.exec("insert into partners (id, name) values (1, 'Partner One')");
  const { rows } = parseGoogleMerchantFeed(FEED);
  const result = await ingestFeed(db, 1, rows);
  assert.equal(result.inserted, 3);
  assert.deepEqual(result.rejected, [{ index: 3, reason: 'bad price' }]);
  const stored = await db.query('select external_id, price_cents, currency from products where available order by 1');
  assert.deepEqual(stored.rows, [
    { external_id: 'A-1', price_cents: 1500, currency: 'EUR' },
    { external_id: 'A-2', price_cents: 3250, currency: 'EUR' },
  ]);
});
