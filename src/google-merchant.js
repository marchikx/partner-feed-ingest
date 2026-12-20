/**
 * Reads a Google Merchant Center XML feed (RSS 2.0 with the g: namespace) into rows for ingestFeed.
 * Dependency-free on purpose: the format is flat, and a partner feed must never be able to pull in entities or DTDs.
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** First value of <g:name> or, when allowed, plain <name> inside one item. */
function field(itemXml, name, allowPlain = false) {
  const tags = allowPlain ? [`g:${name}`, name] : [`g:${name}`];
  for (const tag of tags) {
    const match = itemXml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
    if (!match) continue;
    const raw = match[1].trim();
    const cdata = raw.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
    return (cdata ? cdata[1] : decode(raw)).trim();
  }
  return undefined;
}

/** "15.00 EUR" or "EUR 1.250,00" -> amount text and currency; ingestFeed validates and rejects what it cannot read. */
function parsePrice(text) {
  if (!text) return { price: undefined, currency: undefined };
  const currency = text.match(/[A-Za-z]{3}/)?.[0]?.toUpperCase();
  const amount = text.replace(/[A-Za-z\s]/g, '');
  return { price: amount === '' ? undefined : amount, currency };
}

/**
 * @param {string} xml
 * @returns {{ rows: object[], outOfStock: number }} every item, ready for ingestFeed; out-of-stock items carry available: false, so a big sell-out is not mistaken for a broken feed
 */
export function parseGoogleMerchantFeed(xml) {
  if (typeof xml !== 'string') throw new TypeError('feed must be a string');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('feeds with a DOCTYPE or ENTITY declaration are refused');
  const items = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) ?? [];
  const rows = [];
  let outOfStock = 0;
  for (const itemXml of items) {
    const availability = (field(itemXml, 'availability') ?? 'in stock').toLowerCase().replace(/_/g, ' ');
    const available = availability !== 'out of stock';
    if (!available) outOfStock += 1;
    const { price, currency } = parsePrice(field(itemXml, 'sale_price') || field(itemXml, 'price'));
    rows.push({
      id: field(itemXml, 'id'),
      title: field(itemXml, 'title', true),
      price,
      currency,
      url: field(itemXml, 'link', true),
      available,
    });
  }
  return { rows, outOfStock };
}
