// The Meta (Facebook / Instagram) catalog feed: the same products as the Google feed, in the fields
// Meta reads (GET /feeds/meta.xml, routes/feeds.js). Commerce Manager fetches it on a schedule;
// nothing here holds a Meta credential.
//
// Made from the Google items (lib/googleFeed.js), so price, link, titles and photos cannot differ
// between the two. Only what Meta wants differently is here:
//   - availability is "in stock", with a space;
//   - photos under 500 x 500 px are left out, as Meta refuses them: the next photo becomes the main;
//   - fields Meta does not list (product_detail, product_highlight, unit_pricing_*, ...) are dropped.
//
// `id` IS THE SHOPIFY VARIANT ID AND MUST STAY SO. The Meta Pixel tag in GTM sends the variant id as
// content_ids; that match is how a catalog ad knows which product a visitor looked at. Change one
// without the other and retargeting stops finding products, with no error anywhere.
//
// Field list: https://developers.facebook.com/docs/commerce-platform/catalog/fields
const { buildItems, renderFeed, siteUrl } = require('./googleFeed');

const MIN_IMAGE_PX = 500;

const AVAILABILITY = { in_stock: 'in stock', out_of_stock: 'out of stock' };

// Same name, same value as in the Google feed.
const SHARED_FIELDS = [
  'id',
  'title',
  'description',
  'link',
  'image_link',
  'additional_image_link',
  'price',
  'sale_price',
  'condition',
  'brand',
  'mpn',
  'google_product_category', // Meta reads Google's taxonomy ids
  'product_type',
  'color',
  'material',
  'pattern',
  'size',
  // For product sets: sub-type, price per sq ft band, discount band, sales rank, colour family.
  'custom_label_0',
  'custom_label_1',
  'custom_label_2',
  'custom_label_3',
  'custom_label_4',
];

function toMetaItem(item) {
  return {
    ...Object.fromEntries(SHARED_FIELDS.map((k) => [k, item[k]])),
    availability: AVAILABILITY[item.availability],
  };
}

async function buildMetaFeed({ graphql } = {}) {
  const items = (await buildItems({ graphql, minImagePx: MIN_IMAGE_PX })).map(toMetaItem);
  return { xml: renderFeed(items, siteUrl(), 'Meta catalog'), count: items.length };
}

module.exports = { buildMetaFeed, toMetaItem };
