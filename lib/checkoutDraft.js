const attribution = require('./attribution');

/**
 * The Shopify draft order behind a checkout, from the moment the Razorpay window opens.
 *
 * WHY THE DRAFT EXISTS BEFORE THE MONEY. Checkout goes straight to Razorpay, so Shopify never sees
 * the visit and its own "Abandoned checkouts" list stays empty -- and no API can write to that list.
 * So the draft is created when the customer starts paying, tagged `awaiting-payment`: anybody who
 * leaves sits in Orders -> Drafts with their name, phone, cart and address for a follow-up. On
 * payment the SAME draft is brought up to date and completed, so a paid checkout leaves no stray
 * "abandoned" draft behind.
 *
 * THE DRAFT IS NEVER WHAT DECIDES THE MONEY. Completion still re-reads the cart, re-checks the
 * total against what Razorpay collected, and rewrites the draft from that verified cart before
 * completing it. A draft edited in the admin in between is overwritten, not trusted.
 *
 * Everything here is best-effort at the OPEN stage: a draft Shopify will not create must never
 * stop a customer paying (routes/payment.js catches it and completion creates the draft as before).
 */

const AWAITING_TAG = 'awaiting-payment';
// On the CUSTOMER, so Shopify Flow / Shopify Email can follow up on a checkout that was started and
// never paid. Removed again when they pay.
const CUSTOMER_TAG = 'abandoned-checkout';

const DRAFT_CREATE = `
  mutation createDraft($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder { id }
      userErrors { field message }
    }
  }
`;

const DRAFT_UPDATE = `
  mutation updateDraft($id: ID!, $input: DraftOrderInput!) {
    draftOrderUpdate(id: $id, input: $input) {
      draftOrder { id }
      userErrors { field message }
    }
  }
`;

const DRAFT_DELETE = `
  mutation deleteDraft($input: DraftOrderDeleteInput!) {
    draftOrderDelete(input: $input) {
      deletedId
      userErrors { message }
    }
  }
`;

const TAGS_ADD = `
  mutation tag($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { userErrors { message } }
  }
`;

const TAGS_REMOVE = `
  mutation untag($id: ID!, $tags: [String!]!) {
    tagsRemove(id: $id, tags: $tags) { userErrors { message } }
  }
`;

/**
 * The DraftOrderInput for a checkout.
 *
 *   stage 'open'  -- the Razorpay window has opened; nothing is paid. Tagged awaiting-payment and
 *                    carries the Razorpay ORDER id, so a payment that lands later can be matched.
 *   stage 'paid'  -- payment verified. Carries the Razorpay PAYMENT id; the awaiting tag is gone
 *                    (draftOrderUpdate replaces tags, so leaving it out removes it).
 */
function buildDraftInput({ customerId, cart, record, access = {}, shipTo, billTo, stage, razorpayPaymentId }) {
  const goods = Number(cart.cost?.totalAmount?.amount ?? 0);
  // What the coupon took off the goods, in rupees, per Shopify's own arithmetic.
  const discountAmount = Math.round((Number(cart.cost?.subtotalAmount?.amount ?? 0) - goods) * 100) / 100;
  const paid = stage === 'paid';

  return {
    purchasingEntity: { customerId },
    // No price overrides: Shopify prices the variants itself, so the order total is derived
    // from the catalogue rather than from anything that travelled through the browser.
    lineItems: cart.lines.nodes.map((line) => ({
      variantId: line.merchandise.id,
      quantity: line.quantity,
      customAttributes: (line.attributes || []).map(({ key, value }) => ({ key, value })),
    })),
    // The draft reprices every line from the catalogue, so the coupon Shopify already honoured on
    // the cart has to be re-applied here as the rupee difference it made -- with `value: 0` the
    // order totalled MORE than Razorpay collected and coupon orders never reconciled. At completion
    // the total check guarantees the cart is still the one that was paid for.
    ...(cart.discountCodes?.[0]?.applicable && discountAmount > 0
      ? {
          appliedDiscount: {
            title: cart.discountCodes[0].code,
            value: discountAmount,
            valueType: 'FIXED_AMOUNT',
          },
        }
      : {}),
    // The delivery attributes the warehouse needs, on the order itself — a picker reading the
    // slip should not have to look anywhere else to know it is four floors and no lift.
    customAttributes: [
      paid
        ? { key: 'Razorpay payment', value: String(razorpayPaymentId) }
        : { key: 'Razorpay order', value: String(record.razorpayOrderId) },
      // Which service was bought. Ground and doorstep are two different jobs for the crew.
      { key: 'Unloading', value: record.deliveryOption === 'doorstep' ? 'Doorstep' : 'Ground floor' },
      // The charge, in words, next to the shipping line that carries it. If Shopify ever rejects
      // that line this attribute is the only remaining record of money already collected.
      ...(record.unloading?.amount
        ? [{ key: 'Unloading charge', value: `INR ${record.unloading.amount} (${record.unloading.basis})` }]
        : []),
      // A doorstep order we could not price is a phone call before dispatch, not a free carry.
      ...(record.deliveryOption === 'doorstep' && !record.unloading?.amount
        ? [{ key: 'Unloading charge', value: 'To be confirmed before dispatch' }]
        : []),
      ...(record.gstin
        ? [
            { key: 'GSTIN', value: record.gstin },
            ...(record.company ? [{ key: 'Company', value: record.company }] : []),
          ]
        : []),
      ...(record.invoiceEmail ? [{ key: 'Invoice email', value: record.invoiceEmail }] : []),
      // The number the driver actually calls -- not always the address's or the account's.
      ...(record.contactPhone ? [{ key: 'Delivery contact', value: record.contactPhone }] : []),
      // utm_source / utm_medium / utm_campaign and friends, under their own names.
      ...attribution.asOrderAttributes(record.attribution),
      // The two numbers the delivery crew needs: what has been paid, and what to collect at the door.
      ...(record.paymentMode === 'ppcod'
        ? [
            { key: paid ? 'Advance paid' : 'Advance due', value: `INR ${record.amount}` },
            { key: 'Balance due on delivery', value: `INR ${record.balanceDue}` },
          ]
        : []),
      access.floor !== null && access.floor !== undefined ? { key: 'Floor', value: String(access.floor) } : null,
      typeof access.liftAvailable === 'boolean'
        ? { key: 'Lift available', value: access.liftAvailable ? 'Yes' : 'No' }
        : null,
      access.propertyType ? { key: 'Property type', value: access.propertyType } : null,
    ].filter(Boolean),
    ...(shipTo ? { shippingAddress: shipTo } : {}),
    ...(billTo ? { billingAddress: billTo } : {}),
    // The carry as a priced line, so the Shopify order total equals what Razorpay actually took.
    ...(record.unloading?.amount
      ? {
          shippingLine: {
            title: `Unloading — ${record.unloading.basis}`,
            price: String(record.unloading.amount),
          },
        }
      : {}),
    tags: [
      'razorpay',
      record.paymentMode === 'ppcod' ? 'ppcod' : 'prepaid',
      ...(paid ? [] : [AWAITING_TAG]),
    ],
  };
}

/**
 * Write the draft: update `existingId` when there is one, otherwise (or if the update is refused,
 * e.g. the draft was deleted or completed in the admin) create a fresh draft.
 * Returns { id, userErrors }. Throws only if Shopify itself is unreachable on the create.
 */
async function saveDraft(adminGraphql, input, existingId) {
  if (existingId) {
    const res = await adminGraphql(DRAFT_UPDATE, { id: existingId, input }).catch(() => null);
    const out = res?.draftOrderUpdate;
    if (out?.draftOrder?.id && !out.userErrors?.length) return { id: out.draftOrder.id, userErrors: [] };
  }
  const res = await adminGraphql(DRAFT_CREATE, { input });
  return {
    id: res?.draftOrderCreate?.draftOrder?.id || null,
    userErrors: res?.draftOrderCreate?.userErrors || [],
  };
}

// Best-effort cleanups: none of these may turn a checkout or a paid order into an error.
const deleteDraft = (adminGraphql, id) =>
  adminGraphql(DRAFT_DELETE, { input: { id } }).catch(() => null);

const tagCustomer = (adminGraphql, customerId) =>
  adminGraphql(TAGS_ADD, { id: customerId, tags: [CUSTOMER_TAG] }).catch(() => null);

const untagCustomer = (adminGraphql, customerId) =>
  adminGraphql(TAGS_REMOVE, { id: customerId, tags: [CUSTOMER_TAG] }).catch(() => null);

module.exports = {
  AWAITING_TAG,
  CUSTOMER_TAG,
  buildDraftInput,
  saveDraft,
  deleteDraft,
  tagCustomer,
  untagCustomer,
};
