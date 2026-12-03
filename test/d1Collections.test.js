// The Mongo-shaped D1 layer carries carts, wishlists, payment records and stored credentials, so
// it is tested against real SQLite (node:sqlite, which is what D1 is) with the real migration.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { d1Db } = require('../lib/d1Collections');

// The three D1 statement methods the layer uses, over node:sqlite.
function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../migrations/0001_init.sql'), 'utf8'));
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const make = (args) => ({
        first: async () => stmt.get(...args) ?? null,
        all: async () => ({ results: stmt.all(...args) }),
        run: async () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
      });
      return { bind: (...args) => make(args), ...make([]) };
    },
  };
}

let db;
beforeEach(() => {
  db = d1Db(fakeD1());
});

test('upsert inserts, then updates the same row and keeps $setOnInsert fields', async () => {
  const carts = db.collection('carts');
  await carts.updateOne(
    { customerId: 'gid://shopify/Customer/1' },
    { $set: { customerId: 'gid://shopify/Customer/1', cartId: 'c1' }, $setOnInsert: { createdAt: 'first' } },
    { upsert: true },
  );
  await carts.updateOne(
    { customerId: 'gid://shopify/Customer/1' },
    { $set: { cartId: 'c2' }, $setOnInsert: { createdAt: 'second' } },
    { upsert: true },
  );

  const all = await carts.find({ customerId: 'gid://shopify/Customer/1' }).toArray();
  assert.equal(all.length, 1, 'one row per customer, as the unique index on Mongo');
  assert.equal(all[0].cartId, 'c2');
  assert.equal(all[0].createdAt, 'first', '$setOnInsert only applies on insert');
});

test('a null in $set is stored as null, not dropped', async () => {
  const orders = db.collection('orders');
  await orders.updateOne(
    { razorpayOrderId: 'order_1' },
    { $set: { razorpayOrderId: 'order_1', billingAddressId: 'x' } },
    { upsert: true },
  );
  await orders.updateOne({ razorpayOrderId: 'order_1' }, { $set: { billingAddressId: null } }, { upsert: true });

  const doc = await orders.findOne({ razorpayOrderId: 'order_1' });
  assert.ok('billingAddressId' in doc);
  assert.equal(doc.billingAddressId, null);
});

test('findOne matches on any stored field, and two-field filters', async () => {
  const meta = db.collection('address_meta');
  await meta.updateOne(
    { customerId: 'c', addressId: '1' },
    { $set: { customerId: 'c', addressId: '1', floor: 0, liftAvailable: false } },
    { upsert: true },
  );
  await meta.updateOne(
    { customerId: 'c', addressId: '2' },
    { $set: { customerId: 'c', addressId: '2', floor: 4, liftAvailable: true } },
    { upsert: true },
  );

  assert.equal((await meta.findOne({ customerId: 'c', addressId: '2' })).floor, 4);
  assert.equal((await meta.find({ customerId: 'c' }).toArray()).length, 2);
  // 0 and false survive the round trip: ground floor and "no lift" are answers, not blanks.
  const ground = await meta.findOne({ customerId: 'c', addressId: '1' });
  assert.equal(ground.floor, 0);
  assert.equal(ground.liftAvailable, false);
});

test('update without upsert changes an existing row and creates nothing', async () => {
  const orders = db.collection('orders');
  await orders.updateOne({ razorpayOrderId: 'o' }, { $set: { razorpayOrderId: 'o', status: 'PENDING' } }, { upsert: true });

  const hit = await orders.updateOne({ razorpayOrderId: 'o' }, { $set: { status: 'PAID', razorpayPaymentId: 'pay_1' } });
  assert.equal(hit.matchedCount, 1);
  assert.equal((await orders.findOne({ razorpayPaymentId: 'pay_1' })).status, 'PAID');

  const miss = await orders.updateOne({ razorpayOrderId: 'nope' }, { $set: { status: 'PAID' } });
  assert.equal(miss.matchedCount, 0);
  assert.equal(await orders.findOne({ razorpayOrderId: 'nope' }), null);
});

test('one Razorpay payment cannot be recorded on two orders', async () => {
  const orders = db.collection('orders');
  for (const id of ['a', 'b']) {
    await orders.updateOne({ razorpayOrderId: id }, { $set: { razorpayOrderId: id } }, { upsert: true });
  }
  await orders.updateOne({ razorpayOrderId: 'a' }, { $set: { razorpayPaymentId: 'pay_X' } });
  await assert.rejects(
    orders.updateOne({ razorpayOrderId: 'b' }, { $set: { razorpayPaymentId: 'pay_X' } }),
    /UNIQUE/,
  );
});

test('deleteOne removes only the matching row', async () => {
  const w = db.collection('wishlists');
  await w.updateOne({ sessionId: 's1' }, { $set: { sessionId: 's1', items: [{ productId: 1 }] } }, { upsert: true });
  await w.updateOne({ customerId: 'c1' }, { $set: { customerId: 'c1', items: [] } }, { upsert: true });

  assert.equal((await w.deleteOne({ sessionId: 's1' })).deletedCount, 1);
  assert.equal(await w.findOne({ sessionId: 's1' }), null);
  assert.deepEqual((await w.findOne({ customerId: 'c1' })).items, []);
});

test('collections do not see each other', async () => {
  await db.collection('carts').updateOne({ customerId: 'c' }, { $set: { customerId: 'c', cartId: 'x' } }, { upsert: true });
  assert.equal(await db.collection('wishlists').findOne({ customerId: 'c' }), null);
});

test('anything outside the supported Mongo surface fails loudly', async () => {
  const c = db.collection('orders');
  await assert.rejects(c.findOne({ amount: { $gt: 1 } }), /operator filters/);
  await assert.rejects(c.updateOne({ a: 1 }, { $inc: { n: 1 } }), /not supported/);
  await assert.rejects(c.findOne({ "x') OR 1=1 --": 1 }), /unsupported filter key/);
});

test('Dates come back as Dates, so expiry checks keep working', async () => {
  const otps = db.collection('email_otps');
  const past = new Date(Date.now() - 60_000);
  await otps.updateOne({ _id: 'a@b.co' }, { $set: { hash: 'h', expiresAt: past } }, { upsert: true });

  const doc = await otps.findOne({ _id: 'a@b.co' });
  assert.ok(doc.expiresAt instanceof Date);
  assert.equal(doc.expiresAt.getTime(), past.getTime());
  assert.equal(doc.expiresAt < new Date(), true, 'an expired code reads as expired');
  // Text that merely looks date-ish is left alone.
  await otps.updateOne({ _id: 'x' }, { $set: { note: '2026-01-01' } }, { upsert: true });
  assert.equal((await otps.findOne({ _id: 'x' })).note, '2026-01-01');
});

test('createIndex is accepted (indexes live in migrations)', async () => {
  await db.collection('email_otps').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
});

test('ping works for /health', async () => {
  assert.deepEqual(await db.command({ ping: 1 }), { ok: 1 });
});
