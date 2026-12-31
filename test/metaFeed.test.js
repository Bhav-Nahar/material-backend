// The Meta catalog feed. The Google feed's tests cover how an item is built; these cover what Meta
// needs differently, and the id the Meta Pixel has to match.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildMetaFeed } = require('../lib/metaFeed');
const { buildFeed } = require('../lib/googleFeed');

const img = (name, px) => ({ url: `https://cdn/${name}.jpg?v=1`, altText: '', width: px, height: px });

const product = (images) => ({
  id: 'gid://shopify/Product/111',
  title: 'Tan Brown Louvers Panel',
  handle: 'tan-brown',
  productType: 'Panels',
  vendor: 'Texture House',
  images: { nodes: images },
  variants: {
    nodes: [
      {
        id: 'gid://shopify/ProductVariant/52057691586646',
        sku: 'PNL-1',
        selectedOptions: [{ name: 'Colour', value: 'Tan Brown' }],
        price: { amount: '1049', currencyCode: 'INR' },
        compareAtPrice: { amount: '1399' },
        unitPriceMeasurement: { quantityValue: 3.8, quantityUnit: 'FT2' },
      },
    ],
  },
  features: { value: '["Water Resistant"]' },
});

const graphqlFor = (images) => async () => ({
  products: { pageInfo: { hasNextPage: false }, nodes: [product(images)] },
});
const field = (xml, name) => [...xml.matchAll(new RegExp(`<g:${name}>(.*?)</g:${name}>`, 'g'))].map((m) => m[1]);

test('id is the bare variant id, the one the Meta Pixel sends as content_ids', async () => {
  const { xml, count } = await buildMetaFeed({ graphql: graphqlFor([img('a', 800)]) });
  assert.equal(count, 1);
  assert.deepEqual(field(xml, 'id'), ['52057691586646']);
});

test('availability in Meta spelling; prices as in the Google feed', async () => {
  const { xml } = await buildMetaFeed({ graphql: graphqlFor([img('a', 800)]) });
  assert.deepEqual(field(xml, 'availability'), ['in stock']);
  assert.deepEqual(field(xml, 'price'), ['1399.00 INR']);
  assert.deepEqual(field(xml, 'sale_price'), ['1049.00 INR']);
  assert.deepEqual(field(xml, 'custom_label_2'), ['discount-16-25']);
});

test('Google-only fields are left out', async () => {
  const { xml } = await buildMetaFeed({ graphql: graphqlFor([img('a', 800)]) });
  assert.doesNotMatch(xml, /product_detail|product_highlight|unit_pricing|lifestyle_image|identifier_exists|Google/);
});

test('photos under 500px are left out of the Meta feed, and only there', async () => {
  const graphql = graphqlFor([img('small', 364), img('features_x', 645), img('hand', 645)]);
  const meta = (await buildMetaFeed({ graphql })).xml;
  assert.deepEqual(field(meta, 'image_link'), ['https://cdn/hand.jpg?v=1']);
  assert.deepEqual(field(meta, 'additional_image_link'), ['https://cdn/features_x.jpg?v=1']);
  const google = (await buildFeed({ graphql })).xml;
  assert.deepEqual(field(google, 'image_link'), ['https://cdn/small.jpg?v=1']);
});

test('a product with only small photos keeps them, so Meta reports it', async () => {
  const { xml, count } = await buildMetaFeed({ graphql: graphqlFor([img('small', 364)]) });
  assert.equal(count, 1);
  assert.deepEqual(field(xml, 'image_link'), ['https://cdn/small.jpg?v=1']);
});
