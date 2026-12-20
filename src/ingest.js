import { createHash } from 'node:crypto';

/** A feed that shrinks below this share of the live catalog is not trusted to deactivate anything. */
export const MIN_FEED_SHARE = 0.5;

const CURRENCY = /^[A-Z]{3}$/;

/**
 * "12,50" -> 12.5, "1,250.00" -> 1250, "1.250,00" -> 1250, "1,250" -> 1250.
 * When both separators appear the last one is the decimal mark; a lone separator followed by exactly three digits is a thousands mark.
 * Swiss "1'250.50" (or with U+2019) is 1250.5; the apostrophe is accepted only between groups of three digits.
 * Spaces as thousands marks ("1 250,50", no-break U+00A0, narrow no-break U+202F) are removed first.
 */
export function parseAmount(text) {
  let t = String(text).trim().replace(/\s/g, '');
  if (/['\u2019]/.test(t)) {
    if (!/^\d{1,3}(['\u2019]\d{3})+([.,]\d+)?$/.test(t)) return NaN;
    t = t.replace(/['\u2019]/g, '');
  }
  if (!/^\d[\d.,]*$/.test(t)) return NaN;
  const lastComma = t.lastIndexOf(',');
  const lastDot = t.lastIndexOf('.');
  let normalized;
  if (lastComma !== -1 && lastDot !== -1) {
    const decimal = lastComma > lastDot ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    normalized = t.split(thousands).join('').replace(decimal, '.');
  } else if (lastComma !== -1 || lastDot !== -1) {
    const mark = lastComma !== -1 ? ',' : '.';
    const parts = t.split(mark);
    const thousandsOnly = parts.length > 2 || (mark === ',' && parts[1].length === 3);
    normalized = thousandsOnly ? parts.join('') : parts.join('.');
  } else {
    normalized = t;
  }
  return Number(normalized);
}

/** Returns a normalized row or a rejection reason. Never throws on bad partner data. */
export function validateRow(raw) {
  if (raw === null || typeof raw !== 'object') return { reason: 'not an object' };
  const externalId = typeof raw.id === 'string' || typeof raw.id === 'number' ? String(raw.id).trim() : '';
  if (!externalId) return { reason: 'missing id' };
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) return { reason: 'missing title' };
  const price = typeof raw.price === 'string' ? parseAmount(raw.price) : raw.price;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) return { reason: 'bad price' };
  const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : '';
  if (!CURRENCY.test(currency)) return { reason: 'bad currency' };
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    return { reason: 'bad url' };
  }
  if (url.protocol !== 'https:') return { reason: 'bad url' };
  // Out-of-stock rows stay in the feed: the product is known, just not on sale.
  const available = raw.available !== false;
  return {
    row: { externalId, title, priceCents: Math.round(price * 100), currency, url: url.href, available },
  };
}

function contentHash(row) {
  return createHash('sha256')
    .update([row.title, row.priceCents, row.currency, row.url].join('\u001f'))
    .digest('hex');
}

/**
 * Ingests one partner feed in a single transaction.
 * Running the same feed twice changes nothing the second time.
 * @param {{ transaction: Function }} db  PGlite or any client with the same transaction API
 * @param {number} partnerId
 * @param {unknown[]} rawRows
 */
export async function ingestFeed(db, partnerId, rawRows) {
  if (!Array.isArray(rawRows)) throw new TypeError('feed must be an array of rows');

  const rejected = [];
  const byId = new Map();
  const seenButRejected = new Set();
  let duplicates = 0;
  rawRows.forEach((raw, index) => {
    const result = validateRow(raw);
    if (result.reason) {
      rejected.push({ index, reason: result.reason });
      // A row we cannot read is still proof the partner lists the product: keep the stored version on sale.
      const id = raw !== null && typeof raw === 'object' && (typeof raw.id === 'string' || typeof raw.id === 'number') ? String(raw.id).trim() : '';
      // ...unless the partner says it is out of stock: then the stored version must not stay on sale.
      if (id && raw.available !== false) seenButRejected.add(id);
      return;
    }
    if (byId.has(result.row.externalId)) duplicates += 1;
    byId.set(result.row.externalId, result.row); // last occurrence wins
  });
  const rows = [...byId.values()];

  return db.transaction(async (tx) => {
    const active = await tx.query(
      'select count(*)::int as n from products where partner_id = $1 and available',
      [partnerId],
    );
    const activeBefore = active.rows[0].n;

    const run = await tx.query(
      `insert into feed_runs (partner_id, status, received, inserted, updated, unchanged, rejected, duplicates, deactivated)
       values ($1, 'ok', $2, 0, 0, 0, $3, $4, 0) returning id`,
      [partnerId, rawRows.length, rejected.length, duplicates],
    );
    const runId = run.rows[0].id;

    let inserted = 0;
    let updated = 0;
    for (const row of rows) {
      const hash = contentHash(row);
      const res = await tx.query(
        `insert into products (partner_id, external_id, title, price_cents, currency, url, available, content_hash, last_seen_run)
         values ($1, $2, $3, $4, $5, $6, $9, $7, $8)
         on conflict (partner_id, external_id) do update
           set title = excluded.title, price_cents = excluded.price_cents, currency = excluded.currency,
               url = excluded.url, available = excluded.available, content_hash = excluded.content_hash, updated_at = now()
           where products.content_hash <> excluded.content_hash or products.available <> excluded.available
         returning (xmax = 0) as inserted`,
        [partnerId, row.externalId, row.title, row.priceCents, row.currency, row.url, hash, runId, row.available],
      );
      if (res.rows.length === 1) {
        if (res.rows[0].inserted) inserted += 1;
        else updated += 1;
      }
    }
    const unchanged = rows.length - inserted - updated;

    await tx.query(
      'update products set last_seen_run = $1 where partner_id = $2 and external_id = any($3::text[])',
      [runId, partnerId, [...new Set([...rows.map((r) => r.externalId), ...seenButRejected])]],
    );

    // A truncated or empty feed must not wipe the catalog: leave products as they are and flag the run.
    // Only rows that passed validation count: ids from unreadable rows must not be able to vouch for a feed.
    const trusted = activeBefore === 0 || rows.length >= activeBefore * MIN_FEED_SHARE;
    let deactivated = 0;
    let note = null;
    if (trusted) {
      const gone = await tx.query(
        `update products set available = false, updated_at = now()
         where partner_id = $1 and available and last_seen_run <> $2 returning external_id`,
        [partnerId, runId],
      );
      deactivated = gone.rows.length;
    } else {
      note = `feed has ${rows.length} valid rows against ${activeBefore} live products; nothing deactivated`;
    }

    const status = trusted ? 'ok' : 'needs_review';
    await tx.query(
      `update feed_runs set status = $1, inserted = $2, updated = $3, unchanged = $4, deactivated = $5, note = $6 where id = $7`,
      [status, inserted, updated, unchanged, deactivated, note, runId],
    );

    return { runId, status, received: rawRows.length, inserted, updated, unchanged, duplicates, deactivated, rejected, note };
  });
}
