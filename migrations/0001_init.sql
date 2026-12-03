-- Every collection the backend used on Mongo, as one document table. See lib/d1Collections.js.
CREATE TABLE IF NOT EXISTS docs (
  id         TEXT PRIMARY KEY,
  coll       TEXT NOT NULL,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  updated_at TEXT NOT NULL
);

-- The lookups each route makes, so none of them scans the table.
CREATE INDEX IF NOT EXISTS docs_customer ON docs (coll, json_extract(data, '$.customerId'));
CREATE INDEX IF NOT EXISTS docs_session  ON docs (coll, json_extract(data, '$.sessionId'));
CREATE INDEX IF NOT EXISTS docs_rzp_order ON docs (coll, json_extract(data, '$.razorpayOrderId'));
CREATE INDEX IF NOT EXISTS docs_updated  ON docs (coll, updated_at);

-- The unique index that made payment completion idempotent on Mongo (scripts/init-db.js): one
-- Razorpay payment can be recorded against one order, however often the browser retries.
CREATE UNIQUE INDEX IF NOT EXISTS docs_rzp_payment_unique
  ON docs (json_extract(data, '$.razorpayPaymentId'))
  WHERE coll = 'orders' AND json_extract(data, '$.razorpayPaymentId') IS NOT NULL;
