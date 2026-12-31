// The Google Merchant Center product feed: every product the website sells, as the RSS 2.0 file
// Merchant Center fetches on a schedule (GET /feeds/google.xml, routes/feeds.js). Google pulls it;
// nothing here holds a Google credential. The same feed serves Shopping ads AND the free product
// listings in Google Search / Images / Shopping tab, so every field below works for both.
//
// THE RULE THAT DECIDES PRICE AND AVAILABILITY: what the feed says must match what the product page
// shows. Merchant Center opens each `link` and disapproves the item when they differ. So this reads
// the SAME Storefront fields material-frontend's src/lib/product.js reads, and makes the same calls:
//   - price is the PACK price (what Shopify charges), never the per-sq-ft rate;
//   - every variant is in stock, because inventory is not tracked (see mapProduct's comment there);
//   - only products published to the Storefront channel, i.e. the ones the site can render;
//   - the first 25 variants, as the product page loads;
//   - a variant's photos are its own gallery (custom.variant_images) plus the product photos no
//     colour claims, and its finish is custom.finish before the Finish option.
// Change one of those on the frontend and change it here too.
//
// The Meta catalog feed (lib/metaFeed.js) is made from these same items: a change here reaches both.
//
// Each variant is listed as a product of its own, with NO item_group_id: in this catalogue a
// colour/finish/size is a separate product to the business, and Google must treat it as one too.
// Its link carries ?variant=<id>, which the product page opens on.
//
// EVERYTHING ELSE is there to be found and bid on. Field by field, with what it is for:
//   title / description      ranking, in ads and free listings: built from specs, not the
//                            Shopify title, whose second half is "Suitable For TV Unit, Kitchen..."
//   google_product_category  which category Google files it under (the official taxonomy id)
//   product_type             OUR category path, for Ads product groups: Laminates > Polymer > look
//   color/material/pattern   Shopping filters and matching ("grey matte laminate")
//   size, product_length/width
//   product_detail           the spec table on the listing; product_highlight the bullet points
//   unit_pricing_*           "₹107 / sq ft" under the pack price
//   image_link + additional_image_link + lifestyle_image_link   every photo, best first
//   custom_label_0..4        for Ads only, never shown: see customLabels() below
const { storefrontGraphql } = require('./shopify');

const PAGE_SIZE = 50;
const MAX_PAGES = 40; // 2,000 products: a ceiling against a cursor loop, far above the catalogue

const PRODUCTS_QUERY = `
  query FeedProducts($first: Int!, $after: String) {
    products(first: $first, after: $after, sortKey: BEST_SELLING) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        handle
        description
        productType
        vendor
        seo { title }
        featuredImage { url altText width height }
        images(first: 50) { nodes { url altText width height } }
        collections(first: 10) { nodes { title } }
        variants(first: 25) {
          nodes {
            id
            title
            sku
            selectedOptions { name value }
            price { amount currencyCode }
            compareAtPrice { amount }
            unitPriceMeasurement { quantityValue quantityUnit }
            image { url altText width height }
            pieces: metafield(namespace: "custom", key: "pieces_per_pack") { value }
            packUnit: metafield(namespace: "custom", key: "pack_unit") { value }
            thickness: metafield(namespace: "custom", key: "thickness_mm") { value }
            coveragePerPack: metafield(namespace: "custom", key: "coverage_per_pack") { value }
            finish: metafield(namespace: "custom", key: "finish") { value }
            gallery: metafield(namespace: "custom", key: "variant_images") {
              references(first: 20) { nodes { ... on MediaImage { image { url altText width height } } } }
            }
          }
        }
        material: metafield(namespace: "custom", key: "material") { value }
        look: metafield(namespace: "custom", key: "look") { value }
        application: metafield(namespace: "custom", key: "application") { value }
        features: metafield(namespace: "custom", key: "features") { value }
        flexibility: metafield(namespace: "custom", key: "flexibility") { value }
        colourFamily: metafield(namespace: "custom", key: "colour_family") { value }
        care: metafield(namespace: "custom", key: "care_maintenance") { value }
      }
    }
  }
`;

/** Every product, in best-selling order: the position IS the sales rank (custom_label_3). */
async function fetchAllProducts(graphql = storefrontGraphql) {
  const products = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await graphql(PRODUCTS_QUERY, { first: PAGE_SIZE, after });
    const conn = data?.products;
    products.push(...(conn?.nodes ?? []));
    if (!conn?.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return products;
}

/* ------------------------------------------------------------------ small helpers */

/** gid://shopify/ProductVariant/123 -> "123" */
const numericId = (gid) => String(gid || '').split('/').pop();

const escapeXml = (s) =>
  String(s ?? '')
    // Characters XML 1.0 forbids outright: one stray control character in a description and Google
    // rejects the whole file, not just that item.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const money = (amount, currency) => `${Number(amount).toFixed(2)} ${currency}`;

const list = (json) => {
  try {
    const v = JSON.parse(json || '[]');
    return Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
};

const titleCase = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase())
    .replace(/\bAsa\b/, 'ASA');

/**
 * Spelling and casing as typed in Shopify admin ("LEATHER", "Fliexible metal", "Matt"), fixed on
 * the way to Google, where they become filter values a shopper sees. Fix them in Shopify too; this
 * only keeps the feed clean in the meantime.
 */
const tidy = (s) =>
  titleCase(s)
    .replace(/\bFliexible\b/g, 'Flexible')
    .replace(/\bMatt\b/g, 'Matte');

// Values in custom.material / custom.look that are not a material / pattern to a shopper.
const NOT_A_MATERIAL = new Set(['internal', 'solid', 'solid colour']);
const NOT_A_PATTERN = new Set(['internal']);

const option = (v, name) => (v.selectedOptions || []).find((o) => o.name === name)?.value?.trim() || null;

/** "8X4" -> { label: "8 x 4 ft", length: 8, width: 4 }; anything else -> just its label. */
function parseSize(raw) {
  const m = String(raw || '').match(/^\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(ft)?\s*$/i);
  if (!m) return raw ? { label: raw } : null;
  return { label: `${m[1]} x ${m[2]} ft`, length: Number(m[1]), width: Number(m[2]) };
}

const mm = (v) => {
  const n = Number(v);
  return n > 0 ? `${Number(n.toFixed(2))} mm` : null;
};

// Shopify's unit names -> Merchant Center's. Only area: that is what Material sells by.
const UNIT = { SQUARE_FOOT: 'sqft', SQFT: 'sqft', FT2: 'sqft', SQUARE_METERS: 'sqm', M2: 'sqm' };

/* ------------------------------------------------------------------ category */

// Google's own taxonomy (https://www.google.com/basepages/producttype/taxonomy-with-ids.en-US.txt).
// Decorative laminate is sheet stock for furniture and cabinets; the panels are wall panelling.
const GOOGLE_CATEGORY = {
  laminates: '125', // Hardware > Building Materials > Lumber & Sheet Stock
  panels: '7053', // Hardware > Building Materials > Wall Paneling
};

/** The product's sub-type collection ("Polymer Laminates"), not the catch-all "Laminates". */
function subType(p) {
  const type = String(p.productType || '').toLowerCase();
  return (
    (p.collections?.nodes ?? [])
      .map((c) => c.title?.trim())
      .find((t) => t && t.toLowerCase() !== type && t.toLowerCase().includes(type.replace(/s$/, ''))) || null
  );
}

/* ------------------------------------------------------------------ images */

const urlKey = (u) => String(u || '').split('?')[0];
const isInfographic = (img) => /(^|[\/_-])(features?|size|dimensions?|infographic)([_.-]|$)|– (features|size)/i.test(`${urlKey(img.url)} ${img.altText || ''}`);
const isLifestyle = (img) => /(^|[\/_-])(room|lifestyle|interior|ambience)([_.-]|$)|– (room|lifestyle)/i.test(`${urlKey(img.url)} ${img.altText || ''}`);

/**
 * This variant's photos, in the order Google should use them:
 *   1. the main image: the first photo that is not an infographic (the studio shot, as a rule) --
 *      Google wants the product itself, and text on the main image can get it disapproved;
 *   2. the rest of the photos, plain ones before the infographics with text on them;
 *   3. a room shot, if there is one, as the lifestyle image.
 * Google takes 1 main + 10 additional; a variant's gallery is 4-10, so in practice that is all.
 *
 * `minPx` leaves out photos smaller than that on either side (Meta refuses them), unless every photo
 * is: then they stay, so the item shows up as an error to fix instead of silently going missing.
 */
function imagesFor(v, productMedia, sharedMedia, minPx = 0) {
  const own = (v.gallery?.references?.nodes ?? []).map((n) => n.image).filter((i) => i?.url);
  const pool = own.length ? [...own, ...sharedMedia] : [v.image, ...productMedia].filter((i) => i?.url);
  const seen = new Set();
  const unique = pool.filter((img) => !seen.has(urlKey(img.url)) && seen.add(urlKey(img.url)));
  if (!unique.length) return null;
  const bigEnough = unique.filter((i) => !(i.width < minPx || i.height < minPx));
  const all = bigEnough.length ? bigEnough : unique;

  const main = all.find((i) => !isInfographic(i)) || all[0];
  const rest = all.filter((i) => i !== main);
  const ordered = [...rest.filter((i) => !isInfographic(i)), ...rest.filter(isInfographic)];
  return {
    image_link: main.url,
    additional_image_link: ordered.slice(0, 10).map((i) => i.url),
    lifestyle_image_link: all.find(isLifestyle)?.url || null,
  };
}

/* ------------------------------------------------------------------ custom labels (Ads only) */

/**
 * Five labels Google Ads can split campaigns and bids by. Never shown to shoppers. Each one answers
 * a question a bid strategy actually asks:
 *   0  sub-type          Polymer Laminates vs Acrylic Laminate vs Panels -- different buyers
 *   1  ₹ per sq ft band  how the trade compares laminates; a budget and a premium sheet bid apart
 *   2  discount band     push what is on offer
 *   3  sales rank        Shopify's best-selling order: put money behind what already converts
 *   4  colour family     for creative tests and seasonal pushes ("greys", "woods")
 */
function perSqFtBand(perSqFt) {
  if (!(perSqFt > 0)) return 'per-sqft-unknown';
  if (perSqFt < 75) return 'per-sqft-under-75';
  if (perSqFt < 100) return 'per-sqft-75-100';
  if (perSqFt < 150) return 'per-sqft-100-150';
  if (perSqFt < 250) return 'per-sqft-150-250';
  return 'per-sqft-250-plus';
}

function discountBand(pct) {
  if (!(pct > 0)) return 'no-discount';
  if (pct <= 15) return 'discount-1-15';
  if (pct <= 25) return 'discount-16-25';
  return 'discount-26-plus';
}

function salesTier(rank) {
  if (rank == null) return 'sales-unranked';
  if (rank < 50) return 'bestseller-top-50';
  if (rank < 200) return 'bestseller-top-200';
  return 'catalogue';
}

/* ------------------------------------------------------------------ title & description */

const TITLE_MAX = 150; // Merchant Center's limit
const DESCRIPTION_MAX = 5000;

const mentions = (text, value) => {
  if (!value) return true;
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ');
  return norm(text).includes(norm(value));
};

/**
 * "Oatmeal Beige Synchro Wooden Polymer Laminate PL0009 - 8 x 4 ft, 1 mm, Matte"
 *
 * The base is the product's SEO title (written per product: colour, look, type, code) rather than
 * its Shopify title, which spends half of 150 characters on "Suitable For TV Unit, Kitchen, ...".
 * Then whatever makes THIS variant different -- size, thickness, finish, colour -- unless the base
 * already says it. Front-loaded the way people search: colour + type first, code for the trade.
 */
function buildTitle(p, f) {
  let base = String(p.seo?.title || p.title || '')
    .replace(/\s*[|–-]\s*Texture House\s*$/i, '')
    .trim();
  const extras = [
    f.size && !mentions(base, f.size.label) && !(f.size.length && mentions(base, `${f.size.length} ft x ${f.size.width} ft`))
      ? f.size.label
      : null,
    f.thickness && !mentions(base, f.thickness) ? f.thickness : null,
    f.finish && !mentions(base, f.finish) ? f.finish : null,
    f.colour && !mentions(base, f.colour) ? f.colour : null,
  ].filter(Boolean);
  const suffix = extras.length ? ` - ${extras.join(', ')}` : '';
  if (base.length + suffix.length > TITLE_MAX) {
    const cut = base.slice(0, TITLE_MAX - suffix.length - 1);
    base = `${cut.replace(/[\s,]+\S*$/, '') || cut}…`;
  }
  return (base + suffix).slice(0, TITLE_MAX);
}

/**
 * The Shopify description, then the specs written out as sentences. Google matches searches
 * against this text, and on most products here the Shopify description only repeats the title.
 * No "buy now" or "free delivery": Google treats promotional text in a description as a violation.
 */
function buildDescription(p, f) {
  // Singular in a sentence: "Polymer Laminate by Texture House", not "Polymer Laminates by".
  const typeWord = String(f.subType || p.productType || 'laminate').replace(/s$/i, '');
  const lead = [f.colour, f.pattern, f.material && !mentions(typeWord, f.material) ? f.material : null, typeWord]
    .filter(Boolean)
    .join(' ');
  const specs = [
    f.size && `${f.size.label} ${f.packUnit}`,
    f.coverage && `covering ${f.coverage} sq ft`,
    f.thickness && `${f.thickness} thick`,
    f.finish && `${f.finish.toLowerCase()} finish`,
  ].filter(Boolean);

  const parts = [];
  const own = String(p.description || '').trim();
  if (own && own.toLowerCase() !== String(p.title || '').trim().toLowerCase()) parts.push(own);
  parts.push(`${lead} by ${f.brand}${specs.length ? `: ${specs.join(', ')}` : ''}.`);
  if (f.flexibility) parts.push(`${f.flexibility}.`);
  if (f.features.length) parts.push(`Features: ${f.features.join(', ')}.`);
  if (f.application.length) parts.push(`Suitable for ${f.application.join(', ')}.`);
  if (f.care.length) parts.push(`Care: ${f.care.join(' ')}`);
  return parts.join('\n\n').slice(0, DESCRIPTION_MAX);
}

/* ------------------------------------------------------------------ the item */

/**
 * One Merchant Center item per variant, as plain fields (nested fields as objects). Returns no item
 * for a variant Google would reject anyway (no price, no image), so one bad product cannot sink
 * the feed. `rank` is the product's position in Shopify's best-selling order.
 */
function itemsForProduct(p, siteUrl, rank = null, { minImagePx = 0 } = {}) {
  const variants = p.variants?.nodes ?? [];
  const multi = variants.length > 1;

  // Featured first, then the rest, deduped -- and which of them no variant's gallery claims (shown
  // with every colour on the site, so with every colour here).
  const seen = new Set();
  const productMedia = [p.featuredImage, ...(p.images?.nodes ?? [])]
    .filter((i) => i?.url && !seen.has(urlKey(i.url)) && seen.add(urlKey(i.url)));
  const claimed = new Set(
    variants.flatMap((v) => (v.gallery?.references?.nodes ?? []).map((n) => urlKey(n.image?.url))),
  );
  const sharedMedia = productMedia.filter((i) => !claimed.has(urlKey(i.url)));

  const brand = p.vendor || 'Texture House';
  const materialRaw = p.material?.value;
  const material = materialRaw && !NOT_A_MATERIAL.has(materialRaw.trim().toLowerCase()) ? tidy(materialRaw) : null;
  const lookRaw = p.look?.value;
  const pattern = lookRaw && !NOT_A_PATTERN.has(lookRaw.trim().toLowerCase()) ? tidy(lookRaw) : null;
  const colourFamily = list(p.colourFamily?.value).map(tidy);
  const features = [...new Set(list(p.features?.value))];
  const application = list(p.application?.value);
  const flexibility = p.flexibility?.value?.trim() || null;
  const care = String(p.care?.value || '')
    .split('\n')
    .map((l) => l.replace(/^[•\-*\s]+/, '').trim())
    .filter(Boolean)
    .map((l) => (/[.!]$/.test(l) ? l : `${l}.`));
  const type = String(p.productType || '').trim();
  const sub = subType(p);

  return variants.flatMap((v) => {
    const price = Number(v.price?.amount ?? 0);
    const images = imagesFor(v, productMedia, sharedMedia, minImagePx);
    if (!(price > 0) || !images) return [];

    const currency = v.price?.currencyCode || 'INR';
    const compare = Number(v.compareAtPrice?.amount ?? 0);
    const onSale = compare > price;
    // The ?variant= is what opens the page on THIS variant, so its price is the one shown.
    const link = `${siteUrl}/products/${p.handle}${multi ? `?variant=${numericId(v.id)}` : ''}`;

    const unitQty = Number(v.unitPriceMeasurement?.quantityValue ?? 0);
    const unit = UNIT[String(v.unitPriceMeasurement?.quantityUnit || '').toUpperCase()];
    const coverage = unitQty > 0 && unit === 'sqft' ? unitQty : Number(v.coveragePerPack?.value ?? 0) || null;
    const perSqFt = coverage ? price / coverage : 0;

    const f = {
      brand,
      material,
      pattern,
      subType: sub,
      colour: option(v, 'Colour') || option(v, 'Color') || colourFamily[0] || null,
      size: parseSize(option(v, 'Size')),
      thickness: mm(v.thickness?.value),
      finish: v.finish?.value?.trim() ? tidy(v.finish.value) : option(v, 'Finish') ? tidy(option(v, 'Finish')) : null,
      coverage,
      packUnit: v.packUnit?.value?.trim() || 'sheet',
      pieces: Number(v.pieces?.value ?? 0) || null,
      flexibility,
      features,
      application,
      care,
    };

    const detail = (section, name, value) =>
      value ? { section_name: section, attribute_name: name, attribute_value: String(value).slice(0, 1000) } : null;

    return [
      {
        id: numericId(v.id),
        title: buildTitle(p, f),
        description: buildDescription(p, f),
        link,
        ...images,
        // Google's rule: `price` is the regular price and `sale_price` what is charged today.
        price: money(onSale ? compare : price, currency),
        sale_price: onSale ? money(price, currency) : null,
        availability: 'in_stock',
        condition: 'new',
        brand,
        mpn: v.sku || null,
        // Laminates carry no GTIN. Without this Google flags every SKU-less item "missing identifier".
        identifier_exists: v.sku ? null : 'no',
        google_product_category: GOOGLE_CATEGORY[type.toLowerCase()] || null,
        product_type: [type, sub, pattern].filter(Boolean).join(' > ') || null,
        color: f.colour,
        material,
        pattern,
        size: f.size?.label || null,
        // Google wants inches or centimetres here; the sizes are whole feet.
        product_length: f.size?.length ? `${f.size.length * 12} in` : null,
        product_width: f.size?.width ? `${f.size.width * 12} in` : null,
        // "₹107 / sq ft" under the pack price: the pack covers <measure>, priced per <base>.
        unit_pricing_measure: unit && unitQty > 0 ? `${unitQty} ${unit}` : null,
        unit_pricing_base_measure: unit && unitQty > 0 ? `1 ${unit}` : null,
        product_detail: [
          detail('Dimensions', 'Size', f.size?.label),
          detail('Dimensions', 'Thickness', f.thickness),
          detail('Dimensions', 'Coverage', coverage && `${coverage} sq ft per ${f.packUnit}`),
          detail('Dimensions', 'Pieces per pack', f.pieces > 1 ? f.pieces : null),
          detail('Finish', 'Finish', f.finish),
          detail('Finish', 'Look', pattern && pattern !== f.finish ? pattern : null),
          detail('Finish', 'Material', material),
          detail('Finish', 'Colour family', colourFamily.join(', ')),
          detail('Usage', 'Flexibility', flexibility),
          detail('Usage', 'Suitable for', application.join(', ')),
        ].filter(Boolean),
        product_highlight: [...features, application.length ? `Suitable for ${application.join(', ')}` : null]
          .filter(Boolean)
          .slice(0, 10)
          .map((h) => h.slice(0, 150)),
        custom_label_0: sub || type || null,
        custom_label_1: perSqFtBand(perSqFt),
        custom_label_2: discountBand(onSale ? Math.round((1 - price / compare) * 100) : 0),
        custom_label_3: salesTier(rank),
        custom_label_4: colourFamily[0] || null,
      },
    ];
  });
}

/** Two products whose SEO titles match would give two items one title; the SKU tells them apart. */
function uniqueTitles(items) {
  const counts = new Map();
  for (const i of items) counts.set(i.title, (counts.get(i.title) || 0) + 1);
  for (const i of items) {
    if (counts.get(i.title) > 1 && i.mpn) {
      const suffix = ` (${i.mpn})`;
      i.title = i.title.slice(0, TITLE_MAX - suffix.length) + suffix;
    }
  }
  return items;
}

/* ------------------------------------------------------------------ XML */

function renderField(key, value, indent) {
  if (value && typeof value === 'object') {
    const inner = Object.entries(value)
      .map(([k, v]) => `${indent}  <g:${k}>${escapeXml(v)}</g:${k}>`)
      .join('\n');
    return `${indent}<g:${key}>\n${inner}\n${indent}</g:${key}>`;
  }
  return `${indent}<g:${key}>${escapeXml(value)}</g:${key}>`;
}

function renderItem(item) {
  const lines = [];
  for (const [key, value] of Object.entries(item)) {
    for (const v of [].concat(value)) {
      if (v === null || v === undefined || v === '') continue;
      lines.push(renderField(key, v, '      '));
    }
  }
  return `    <item>\n${lines.join('\n')}\n    </item>`;
}

function renderFeed(items, siteUrl, destination = 'Google Merchant Center') {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">',
    '  <channel>',
    '    <title>Texture House</title>',
    `    <link>${escapeXml(siteUrl)}</link>`,
    `    <description>Texture House product feed for ${escapeXml(destination)}</description>`,
    ...items.map(renderItem),
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}

const siteUrl = () => (process.env.SITE_URL || 'https://texturehouse.in').replace(/\/+$/, '');

/** Every item the site sells, titles made unique. `options` as itemsForProduct takes them. */
async function buildItems({ graphql, ...options } = {}) {
  const site = siteUrl();
  const products = await fetchAllProducts(graphql);
  return uniqueTitles(products.flatMap((p, rank) => itemsForProduct(p, site, rank, options)));
}

async function buildFeed({ graphql } = {}) {
  const site = siteUrl();
  const items = await buildItems({ graphql });
  return { xml: renderFeed(items, site), count: items.length };
}

module.exports = {
  buildFeed,
  buildItems,
  siteUrl,
  itemsForProduct,
  renderFeed,
  escapeXml,
  fetchAllProducts,
  buildTitle,
  parseSize,
  perSqFtBand,
  discountBand,
  salesTier,
};
