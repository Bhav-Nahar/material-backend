// The draft made when Razorpay opens is what shows an abandoned checkout in Shopify, and the same
// draft becomes the paid order. These pin the two stages apart and the update-or-create fallback.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildDraftInput,
  saveDraft,
  AWAITING_TAG,
} = require('../lib/checkoutDraft');

const cart = {
  cost: { totalAmount: { amount: '900.0' }, subtotalAmount: { amount: '1000.0' } },
  discountCodes: [{ code: 'MATERIAL100', applicable: true }],
  lines: {
    nodes: [{ id: 'line1', quantity: 2, attributes: [], merchandise: { id: 'gid://shopify/ProductVariant/1' } }],
  },
};

const record = {
  razorpayOrderId: 'order_ABC',
  paymentMode: 'full',
  deliveryOption: 'doorstep',
  unloading: { amount: 300, basis: '2 floors' },
  amount: 1200,
  balanceDue: 0,
  contactPhone: '9876543210',
};

const attr = (input, key) => input.customAttributes.find((a) => a.key === key)?.value;

test('an open checkout is tagged awaiting-payment and carries the Razorpay order id', () => {
  const input = buildDraftInput({ customerId: 'gid://shopify/Customer/1', cart, record, stage: 'open' });
  assert.ok(input.tags.includes(AWAITING_TAG));
  assert.equal(attr(input, 'Razorpay order'), 'order_ABC');
  assert.equal(attr(input, 'Razorpay payment'), undefined);
  assert.deepEqual(input.purchasingEntity, { customerId: 'gid://shopify/Customer/1' });
  assert.equal(input.shippingLine.price, '300');
  assert.equal(input.appliedDiscount.value, 100);
});

test('a paid checkout drops the awaiting tag and carries the payment id', () => {
  const input = buildDraftInput({
    customerId: 'c',
    cart,
    record,
    stage: 'paid',
    razorpayPaymentId: 'pay_XYZ',
  });
  assert.ok(!input.tags.includes(AWAITING_TAG));
  assert.deepEqual(input.tags, ['razorpay', 'prepaid']);
  assert.equal(attr(input, 'Razorpay payment'), 'pay_XYZ');
  assert.equal(attr(input, 'Razorpay order'), undefined);
});

test('a ppcod advance reads as due before payment and paid after', () => {
  const ppcod = { ...record, paymentMode: 'ppcod', amount: 300, balanceDue: 900 };
  const open = buildDraftInput({ customerId: 'c', cart, record: ppcod, stage: 'open' });
  const paid = buildDraftInput({ customerId: 'c', cart, record: ppcod, stage: 'paid', razorpayPaymentId: 'p' });
  assert.equal(attr(open, 'Advance due'), 'INR 300');
  assert.equal(attr(paid, 'Advance paid'), 'INR 300');
  assert.equal(attr(paid, 'Balance due on delivery'), 'INR 900');
});

const fakeShopify = (responses) => {
  const calls = [];
  const fn = async (query, variables) => {
    const op = /draftOrder(Create|Update)/.exec(query)[0];
    calls.push({ op, variables });
    const r = responses[op];
    if (r instanceof Error) throw r;
    return r;
  };
  fn.calls = calls;
  return fn;
};

test('an existing draft is updated, not duplicated', async () => {
  const gql = fakeShopify({ draftOrderUpdate: { draftOrderUpdate: { draftOrder: { id: 'D1' }, userErrors: [] } } });
  const out = await saveDraft(gql, { tags: [] }, 'D1');
  assert.deepEqual(out, { id: 'D1', userErrors: [] });
  assert.deepEqual(gql.calls.map((c) => c.op), ['draftOrderUpdate']);
});

test('a draft that can no longer be updated is replaced by a new one', async () => {
  const gql = fakeShopify({
    draftOrderUpdate: { draftOrderUpdate: { draftOrder: null, userErrors: [{ message: 'Draft order is completed' }] } },
    draftOrderCreate: { draftOrderCreate: { draftOrder: { id: 'D2' }, userErrors: [] } },
  });
  const out = await saveDraft(gql, { tags: [] }, 'D1');
  assert.equal(out.id, 'D2');
  assert.deepEqual(gql.calls.map((c) => c.op), ['draftOrderUpdate', 'draftOrderCreate']);
});

test('no previous draft means a straight create, and its errors come back', async () => {
  const gql = fakeShopify({
    draftOrderCreate: { draftOrderCreate: { draftOrder: null, userErrors: [{ message: 'bad zip' }] } },
  });
  const out = await saveDraft(gql, { tags: [] }, null);
  assert.equal(out.id, null);
  assert.equal(out.userErrors[0].message, 'bad zip');
  assert.deepEqual(gql.calls.map((c) => c.op), ['draftOrderCreate']);
});
