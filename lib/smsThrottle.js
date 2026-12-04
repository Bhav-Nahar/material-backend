// Per-phone limits on send-otp. The global @fastify/rate-limit in index.js caps by
// IP, which does nothing about one attacker cycling IPs against one number, or
// about your MSG91 bill.
//
// ponytail: in-process Map, so the limits are per instance — two instances behind a
// load balancer means double the allowance. Correct for one Cloud Run container.
// Move to Redis when you scale past one, or if you want the counters to survive a
// deploy. The Map also only sheds a number's history when that number comes back,
// so it grows with distinct callers until the process restarts; a few MB per 100k
// numbers, which the same Redis move fixes for good.
const COOLDOWN_MS = 60 * 1000;
const DAILY_LIMIT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

const log = new Map(); // mobile91 -> number[] of send timestamps

const prune = (times, now) => times.filter((t) => now - t < DAY_MS);

// The rule itself, on a list of send times. Shared by the in-memory and the stored versions.
function decide(times, now) {
  const last = times[times.length - 1];
  if (last && now - last < COOLDOWN_MS) {
    return { retryAfter: Math.ceil((COOLDOWN_MS - (now - last)) / 1000), reason: 'cooldown' };
  }
  if (times.length >= DAILY_LIMIT) {
    return { retryAfter: Math.ceil((times[0] + DAY_MS - now) / 1000), reason: 'daily_limit' };
  }
  return null;
}

// Returns null if the send is allowed, otherwise { retryAfter, reason }.
function check(mobile91, now = Date.now()) {
  return decide(prune(log.get(mobile91) || [], now), now);
}

function record(mobile91, now = Date.now()) {
  const times = prune(log.get(mobile91) || [], now);
  times.push(now);
  log.set(mobile91, times);
}

/*
  STORED, for Cloudflare Workers. A Worker has no single long-lived process: requests land on many
  isolates and each starts with an empty Map, so the in-memory limit above would let one number be
  texted from every isolate. The counts live in the `sms_throttle` collection instead, which also
  means they survive a deploy (the ponytail note above, resolved).

  If the store is unreachable the in-memory limit still applies. Better a per-isolate cap than none:
  the MSG91 bill is what this protects.
*/
const COLL = 'sms_throttle';

async function checkStored(db, mobile91, now = Date.now()) {
  if (!db) return check(mobile91, now);
  try {
    const doc = await db.collection(COLL).findOne({ mobile: mobile91 });
    return decide(prune(doc?.times || [], now), now);
  } catch {
    return check(mobile91, now);
  }
}

async function recordStored(db, mobile91, now = Date.now()) {
  record(mobile91, now);
  if (!db) return;
  try {
    const doc = await db.collection(COLL).findOne({ mobile: mobile91 });
    const times = prune(doc?.times || [], now);
    times.push(now);
    await db
      .collection(COLL)
      .updateOne({ mobile: mobile91 }, { $set: { mobile: mobile91, times } }, { upsert: true });
  } catch {
    // Counted in memory above; the stored count catches up on the next successful write.
  }
}

module.exports = { check, record, checkStored, recordStored, COOLDOWN_MS, DAILY_LIMIT };
