/**
 * The slice of the MongoDB driver this backend uses, over Cloudflare D1.
 *
 * WHY A SHIM AND NOT A REWRITE. Every route and lib here talks to `db.collection(name)` with four
 * calls -- findOne, find().toArray, updateOne ($set / $setOnInsert / upsert) and deleteOne -- and
 * every filter is plain equality on one or two top-level fields. Implementing exactly that, and
 * nothing more, leaves the payment, login and address code byte-for-byte what was tested on Mongo,
 * instead of re-deriving each query by hand where a slip moves money.
 *
 * Anything outside that surface throws rather than half-working: an operator filter ({ $gt: 1 }),
 * a nested key, or an update operator other than $set/$setOnInsert is a loud error at the call site.
 *
 * STORAGE. One table, `docs`: (id, coll, data JSON, updated_at). Filters become json_extract
 * equality. The Mongo unique indexes from scripts/init-db.js are recreated as expression indexes in
 * migrations/0001_init.sql, so a retried payment still cannot record a second order.
 *
 * UPSERT IS ONE STATEMENT. The row id is derived from the upsert filter (collection + the filter's
 * values), so `INSERT ... ON CONFLICT(id) DO UPDATE` is atomic -- two requests racing the same
 * customer's cart pointer cannot produce two rows, which a read-then-write would allow.
 */

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

const toJsonValue = (v) => (v instanceof Date ? v.toISOString() : v);

// JSON.stringify turns Dates into ISO strings already; this exists for top-level scalar binds.
const scalar = (v) => {
  v = toJsonValue(v);
  if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
    return typeof v === 'boolean' ? (v ? 1 : 0) : v;
  }
  throw new Error(`d1Collections: filter values must be scalars, got ${typeof v}`);
};

function whereFor(coll, filter = {}) {
  const keys = Object.keys(filter);
  const clauses = ['coll = ?'];
  const binds = [coll];
  for (const k of keys) {
    if (!KEY.test(k)) throw new Error(`d1Collections: unsupported filter key "${k}"`);
    const v = filter[k];
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      throw new Error(`d1Collections: operator filters are not supported ("${k}")`);
    }
    if (v === null || v === undefined) {
      clauses.push(`json_extract(data, '$.${k}') IS NULL`);
    } else {
      clauses.push(`json_extract(data, '$.${k}') = ?`);
      binds.push(scalar(v));
    }
  }
  return { sql: clauses.join(' AND '), binds };
}

// Stable id for an upsert target: the same filter always names the same row.
function idFor(coll, filter) {
  const parts = Object.keys(filter)
    .sort()
    .map((k) => `${k}=${String(toJsonValue(filter[k]))}`);
  return `${coll}:${parts.join('&')}`;
}

function checkUpdate(update) {
  for (const op of Object.keys(update || {})) {
    if (op !== '$set' && op !== '$setOnInsert') {
      throw new Error(`d1Collections: update operator ${op} is not supported`);
    }
  }
  for (const k of Object.keys(update.$set || {})) {
    if (!KEY.test(k)) throw new Error(`d1Collections: unsupported $set key "${k}"`);
  }
}

// Dates go in as ISO strings (JSON has no Date) and MUST come back as Dates, as they do from Mongo.
// lib/emailOtp.js checks `doc.expiresAt < new Date()`: a string on the left makes that comparison
// NaN-false, so a login code would never expire. Only exact toISOString() output is revived.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const revive = (_k, v) => (typeof v === 'string' && ISO.test(v) ? new Date(v) : v);

const parse = (row) => (row ? JSON.parse(row.data, revive) : null);

function collection(d1, coll) {
  return {
    async findOne(filter) {
      const { sql, binds } = whereFor(coll, filter);
      const row = await d1.prepare(`SELECT data FROM docs WHERE ${sql} LIMIT 1`).bind(...binds).first();
      return parse(row);
    },

    find(filter) {
      return {
        async toArray() {
          const { sql, binds } = whereFor(coll, filter);
          const { results } = await d1.prepare(`SELECT data FROM docs WHERE ${sql}`).bind(...binds).all();
          return (results || []).map(parse);
        },
      };
    },

    async updateOne(filter, update, options = {}) {
      checkUpdate(update);
      const set = update.$set || {};
      const now = new Date().toISOString();

      // json_set per key rather than json_patch: json_patch DELETES a key whose new value is null,
      // and null is a real answer here (billingAddressId: null means "same as delivery").
      const setKeys = Object.keys(set);
      const setExpr = setKeys.length
        ? `json_set(data, ${setKeys.map((k) => `'$.${k}', json(?)`).join(', ')})`
        : 'data';
      const setBinds = setKeys.map((k) => JSON.stringify(toJsonValue(set[k]) ?? null));

      if (options.upsert) {
        const doc = JSON.parse(JSON.stringify({ ...filter, ...(update.$setOnInsert || {}), ...set }));
        const res = await d1
          .prepare(
            `INSERT INTO docs (id, coll, data, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET data = ${setExpr.replace(/\bdata\b/, 'docs.data')}, updated_at = ?`,
          )
          .bind(idFor(coll, filter), coll, JSON.stringify(doc), now, ...setBinds, now)
          .run();
        return { acknowledged: true, upserted: res.meta?.changes ?? 1 };
      }

      const { sql, binds } = whereFor(coll, filter);
      const res = await d1
        .prepare(
          `UPDATE docs SET data = ${setExpr}, updated_at = ?
           WHERE id = (SELECT id FROM docs WHERE ${sql} LIMIT 1)`,
        )
        .bind(...setBinds, now, ...binds)
        .run();
      return { acknowledged: true, matchedCount: res.meta?.changes ?? 0 };
    },

    // Mongo index management. The indexes live in migrations/; TTL expiry is the daily cron in
    // worker.mjs, and every reader that cares (emailOtp) also checks expiry itself.
    async createIndex() {
      return 'managed-in-migrations';
    },

    async deleteOne(filter) {
      const { sql, binds } = whereFor(coll, filter);
      const res = await d1
        .prepare(`DELETE FROM docs WHERE id = (SELECT id FROM docs WHERE ${sql} LIMIT 1)`)
        .bind(...binds)
        .run();
      return { acknowledged: true, deletedCount: res.meta?.changes ?? 0 };
    },
  };
}

/** A `db` object shaped like the Mongo driver's, for the code that takes one. */
function d1Db(d1) {
  return {
    collection: (name) => collection(d1, name),
    // /health's `db.command({ ping: 1 })`.
    async command() {
      await d1.prepare('SELECT 1').first();
      return { ok: 1 };
    },
  };
}

module.exports = { d1Db, idFor, whereFor };
