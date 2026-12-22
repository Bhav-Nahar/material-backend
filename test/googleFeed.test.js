// The Merchant Center feed. Two kinds of check: the fields Google compares with the product page
// (pack price, sale price, the variant's own link) must be exactly right, and the fields that exist
// to be found and bid on must be filled from the metafields, not left empty.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const feed = require('../lib/googleFeed');
const { itemsForProduct, buildFeed, escapeXml, parseSize, perSqFtBand, discountBand, salesTier } = feed;

const SITE = 'https://texturehouse.in';
const img = (name, alt = '') => ({ url: `https://cdn/${name}.jpg?v=1`, altText: alt });
const gallery = (...names) => ({ references: { nodes: names.map((n) => ({ image: img(n) })) } });

const variant = (overrides = {}) => ({
  id: 'gid://shopify/ProductVariant/1',
  title: '8X4 / Oatmeal Beige',
  sku: 'LAM-PL0009-8X4',
  selectedOptions: [
    { name: 'Size', value: '8X4' },
    { name: 'Colour', value: 'Oatmeal Beige' },
  ],
  price: { amount: '3416.0', currencyCode: 'INR' },
  compareAtPrice: { amount: '4583.0' },
  unitPriceMeasurement: { quantityValue: 32, quantityUnit: 'FT2' },
  image: null,
  pieces: { value: '1' },
  packUnit: { value: 'sheet' },
  thickness: { value: '1.0' },
  coveragePerPack: { value: '32.0' },
  finish: { value: 'Matt' },
  gallery: gallery('studio_a', 'page-08_photo-02', 'features_a', 'hand_a', 'room_a'),
  ...overrides,
});

const product = (overrides = {}) => ({
  id: 'gid://shopify/Product/111',
  title: 'Oatmeal Beige PL0009 Synchro Wooden Finish Polymer Laminate, 1 mm Thickness, Suitable For TV Unit, Kitchen',
  handle: 'oatmeal-beige-pl0009',
  description: 'Oatmeal Beige PL0009 Synchro Wooden Finish Polymer Laminate, 1 mm Thickness, Suitable For TV Unit, Kitchen',
  productType: 'Laminates',
  vendor: 'Texture House',
  seo: { title: 'Oatmeal Beige Synchro Wooden Polymer Laminate PL0009 | Texture House' },
  featuredImage: img('studio_a'),
  images: { nodes: [img('studio_a'), img('shared_extra')] },
  collections: { nodes: [{ title: 'Laminates' }, { title: 'Polymer Laminates' }] },
  variants: { nodes: [variant()] },
  material: { value: 'POLYMER' },
  look: { value: 'Synchro Wooden' },
  application: { value: '["Kitchen","Bathroom"]' },
  features: { value: '["Scratch Resistant","UV Resistant","Scratch Resistant"]' },
  flexibility: { value: '180° Bendable' },
  colourFamily: { value: '["Beige"]' },
  care: { value: '• Use a mild cleaning solvent\n• Use a microfiber cloth' },
  ...overrides,
});

test('price, sale price and link: the fields Google checks against the page', () => {
  const [item] = itemsForProduct(product(), SITE);
  assert.equal(item.id, '1');
  assert.equal(item.link, 'https://texturehouse.in/products/oatmeal-beige-pl0009');
  assert.equal(item.price, '4583.00 INR');
  assert.equal(item.sale_price, '3416.00 INR');
  assert.equal(item.availability, 'in_stock');
  assert.equal('item_group_id' in item, false);
});

test('every variant is its own product, linking to itself', () => {
  const p = product({
    variants: {
      nodes: [
        variant(),
        variant({
          id: 'gid://shopify/ProductVariant/2',
          sku: 'LAM-PL0009-10X4',
          selectedOptions: [{ name: 'Size', value: '10X4' }],
          price: { amount: '4648', currencyCode: 'INR' },
          compareAtPrice: { amount: '4648' },
          unitPriceMeasurement: { quantityValue: 40, quantityUnit: 'FT2' },
        }),
      ],
    },
  });
  const [a, b] = itemsForProduct(p, SITE);
  assert.equal(a.link, 'https://texturehouse.in/products/oatmeal-beige-pl0009?variant=1');
  assert.equal(b.link, 'https://texturehouse.in/products/oatmeal-beige-pl0009?variant=2');
  assert.equal(b.sale_price, null, 'compare-at equal to price is not a discount');
  assert.notEqual(a.title, b.title);
});

test('title: the SEO title, brand suffix dropped, plus what makes this variant different', () => {
  const [item] = itemsForProduct(product(), SITE);
  assert.equal(item.title, 'Oatmeal Beige Synchro Wooden Polymer Laminate PL0009 - 8 x 4 ft, 1 mm, Matte');
});

test('description: specs written out, no repeat of the title, no promotional text', () => {
  const [item] = itemsForProduct(product(), SITE);
  assert.doesNotMatch(item.description, /Suitable For TV Unit, Kitchen$/m, 'title-only description is dropped');
  assert.match(item.description, /Oatmeal Beige Synchro Wooden Polymer Laminate by Texture House: 8 x 4 ft sheet, covering 32 sq ft, 1 mm thick, matte finish\./);
  assert.match(item.description, /Features: Scratch Resistant, UV Resistant\./);
  assert.match(item.description, /Suitable for Kitchen, Bathroom\./);
  assert.match(item.description, /Care: Use a mild cleaning solvent\. Use a microfiber cloth\./);
  assert.doesNotMatch(item.description, /buy|shop online|free/i);
});

test('images: main is the first non-infographic, infographics last, room shot as lifestyle', () => {
  const [item] = itemsForProduct(product(), SITE);
  assert.equal(item.image_link, 'https://cdn/studio_a.jpg?v=1');
  assert.deepEqual(item.additional_image_link, [
    'https://cdn/page-08_photo-02.jpg?v=1',
    'https://cdn/hand_a.jpg?v=1',
    'https://cdn/room_a.jpg?v=1',
    'https://cdn/shared_extra.jpg?v=1', // in no variant's gallery, so shown with every one
    'https://cdn/features_a.jpg?v=1',
  ]);
  assert.equal(item.lifestyle_image_link, 'https://cdn/room_a.jpg?v=1');
});

test('images: an infographic is never the main image, even when it comes first', () => {
  const p = product({ variants: { nodes: [variant({ gallery: gallery('features_x', 'studio_y') })] } });
  const [item] = itemsForProduct(p, SITE);
  assert.equal(item.image_link, 'https://cdn/studio_y.jpg?v=1');
});

test('images: a variant claims its photos; another colour never shows them', () => {
  const p = product({
    images: { nodes: [img('studio_a'), img('studio_b')] },
    variants: {
      nodes: [
        variant({ gallery: gallery('studio_a') }),
        variant({ id: 'gid://shopify/ProductVariant/2', gallery: gallery('studio_b') }),
      ],
    },
  });
  const [a, b] = itemsForProduct(p, SITE);
  assert.deepEqual([a.image_link, ...a.additional_image_link], ['https://cdn/studio_a.jpg?v=1']);
  assert.deepEqual([b.image_link, ...b.additional_image_link], ['https://cdn/studio_b.jpg?v=1']);
});

test('category, product type and the shopper-facing attributes, tidied', () => {
  const [item] = itemsForProduct(product(), SITE);
  assert.equal(item.google_product_category, '125');
  assert.equal(item.product_type, 'Laminates > Polymer Laminates > Synchro Wooden');
  assert.equal(item.color, 'Oatmeal Beige');
  assert.equal(item.material, 'Polymer'); // was "POLYMER"
  assert.equal(item.pattern, 'Synchro Wooden');
  assert.equal(item.size, '8 x 4 ft');
  assert.equal(item.product_length, '96 in');
  assert.equal(item.product_width, '48 in');
  assert.equal(item.unit_pricing_measure, '32 sqft');
  assert.equal(item.unit_pricing_base_measure, '1 sqft');

  const [panel] = itemsForProduct(
    product({
      productType: 'Panels',
      collections: { nodes: [{ title: 'Panels' }] },
      look: { value: 'Fliexible metal' },
      material: { value: 'Internal' },
    }),
    SITE,
  );
  assert.equal(panel.google_product_category, '7053');
  assert.equal(panel.product_type, 'Panels > Flexible Metal');
  assert.equal(panel.material, null, '"Internal" is not a material');
});

test('product_detail and product_highlight come from the metafields', () => {
  const [item] = itemsForProduct(product(), SITE);
  const detail = Object.fromEntries(item.product_detail.map((d) => [d.attribute_name, d.attribute_value]));
  assert.deepEqual(detail, {
    Size: '8 x 4 ft',
    Thickness: '1 mm',
    Coverage: '32 sq ft per sheet',
    Finish: 'Matte',
    Look: 'Synchro Wooden',
    Material: 'Polymer',
    'Colour family': 'Beige',
    Flexibility: '180° Bendable',
    'Suitable for': 'Kitchen, Bathroom',
  });
  assert.deepEqual(item.product_highlight, ['Scratch Resistant', 'UV Resistant', 'Suitable for Kitchen, Bathroom']);
});

test('custom labels for Ads', () => {
  const [item] = itemsForProduct(product(), SITE, 3);
  assert.equal(item.custom_label_0, 'Polymer Laminates');
  assert.equal(item.custom_label_1, 'per-sqft-100-150'); // 3416 / 32 = 106.75
  assert.equal(item.custom_label_2, 'discount-16-25'); // 1 - 3416/4583 = 25.5% -> 25
  assert.equal(item.custom_label_3, 'bestseller-top-50');
  assert.equal(item.custom_label_4, 'Beige');

  assert.equal(perSqFtBand(0), 'per-sqft-unknown');
  assert.equal(perSqFtBand(74.99), 'per-sqft-under-75');
  assert.equal(perSqFtBand(300), 'per-sqft-250-plus');
  assert.equal(discountBand(0), 'no-discount');
  assert.equal(discountBand(15), 'discount-1-15');
  assert.equal(discountBand(16), 'discount-16-25');
  assert.equal(salesTier(49), 'bestseller-top-50');
  assert.equal(salesTier(50), 'bestseller-top-200');
  assert.equal(salesTier(200), 'catalogue');
});

test('parseSize reads the Size option', () => {
  assert.deepEqual(parseSize('8X4'), { label: '8 x 4 ft', length: 8, width: 4 });
  assert.deepEqual(parseSize('10 x 4'), { label: '10 x 4 ft', length: 10, width: 4 });
  assert.deepEqual(parseSize('Custom'), { label: 'Custom' });
  assert.equal(parseSize(null), null);
});

test('variants Google would reject are left out, not sent broken', () => {
  const noImage = product({
    featuredImage: null,
    images: { nodes: [] },
    variants: { nodes: [variant({ gallery: null })] },
  });
  assert.deepEqual(itemsForProduct(noImage, SITE), []);
  const free = product({ variants: { nodes: [variant({ price: { amount: '0', currencyCode: 'INR' } })] } });
  assert.deepEqual(itemsForProduct(free, SITE), []);
});

test('escapes markup and drops characters XML forbids', () => {
  assert.equal(escapeXml('Tiles & <Co> "x" \u0001'), 'Tiles &amp; &lt;Co&gt; &quot;x&quot; ');
});

test('buildFeed pages through, ranks by position, nests product_detail, and dedupes titles', async () => {
  const twin = product({
    id: 'gid://shopify/Product/222',
    handle: 'twin',
    variants: { nodes: [variant({ id: 'gid://shopify/ProductVariant/9', sku: 'TWIN-SKU' })] },
  });
  const pages = [
    { products: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [product()] } },
    { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [twin] } },
  ];
  const seen = [];
  const { xml, count } = await buildFeed({
    graphql: async (_q, vars) => {
      seen.push(vars.after);
      return pages.shift();
    },
  });
  assert.deepEqual(seen, [null, 'c1']);
  assert.equal(count, 2);
  assert.match(xml, /xmlns:g="http:\/\/base.google.com\/ns\/1.0"/);
  assert.match(
    xml,
    /<g:product_detail>\s*<g:section_name>Dimensions<\/g:section_name>\s*<g:attribute_name>Size<\/g:attribute_name>/,
  );
  assert.match(xml, /<g:product_type>Laminates &gt; Polymer Laminates &gt; Synchro Wooden<\/g:product_type>/);
  // Same SEO title on two products: the SKU is added so the titles differ.
  assert.match(xml, /PL0009 - 8 x 4 ft, 1 mm, Matte \(TWIN-SKU\)<\/g:title>/);
  assert.match(xml, /<g:custom_label_3>bestseller-top-50<\/g:custom_label_3>/);
});
