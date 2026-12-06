const crypto = require('crypto');

// Shopify rejects a customer password over 40 characters with a 422. randomBytes(n) hex-encodes to
// 2n characters, so 16 bytes is 32 chars — under the cap with room to spare, and still 128 bits of
// entropy for a password that is generated, used once and never stored. 24 bytes (48 chars) tripped
// the limit and took down BOTH register and login, since the token rotation below uses the same call.
const PASSWORD_BYTES = 16;
const { adminGraphql, adminRest, storefrontGraphql } = require('./shopify');
const customerPassword = require('./customerPassword');
const attribution = require('./attribution');

// ID ONLY. The texturehouse store's Admin app (Settings > Develop apps, the shpat_ token -- see
// lib/adminToken) is not approved for protected customer data, and on this plan cannot be: asking a
// customer node for email, name or phone fails the whole query with "This app is not approved to
// access the Customer object". Search by email/phone still filters correctly server-side; it is only
// READING those fields that is refused. So lookups return the id plus what we searched with (which
// the caller already holds -- the email is OTP-verified), and the profile comes from the Storefront
// API once there is a session (see `profile`). Asking for more here broke every login (2026-12-06).
const CUSTOMER_FIELDS = 'id';

// Search moved to Admin GraphQL — Lucira used REST customers/search.json, which
// Shopify is retiring. `query` is a variable, so a phone number can't break out
// of the search string.
async function findByPhone(mobile91) {
  const data = await adminGraphql(
    `query findCustomer($q: String!) {
       customers(first: 1, query: $q) { nodes { ${CUSTOMER_FIELDS} } }
     }`,
    { q: `phone:+${mobile91}` },
  );
  const node = data?.customers?.nodes?.[0];
  return node ? { id: node.id, phone: `+${mobile91}` } : null;
}

async function findByEmail(email) {
  const data = await adminGraphql(
    `query findCustomer($q: String!) {
       customers(first: 1, query: $q) { nodes { ${CUSTOMER_FIELDS} } }
     }`,
    { q: `email:${JSON.stringify(email)}` },
  );
  const node = data?.customers?.nodes?.[0];
  return node ? { id: node.id, email } : null;
}

// The signed-in customer's own details, read through the Storefront API with THEIR token -- which
// is allowed even where the Admin app may not read customer PII. Null on any failure: a session
// without a display name is still a session.
async function profile(accessToken) {
  const data = await storefrontGraphql(
    `query me($t: String!) { customer(customerAccessToken: $t) { email firstName lastName phone } }`,
    { t: accessToken },
  ).catch(() => null);
  return data?.customer || null;
}

const numericId = (gid) => String(gid || '').split('/').pop();

// Shopify has no "log this user in, I vouch for them" primitive outside Multipass,
// and customerAccessTokenCreate needs an email + password. So we set a throwaway
// password we alone know, immediately trade it for a token, and never keep it.
//
// ponytail: this rotates the customer's password on every login, which also
// invalidates their other sessions and costs one Admin API write on the hot path.
// It is the standard workaround for phone-OTP login on a headless Shopify store.
// Upgrade path is Multipass (Plus) or the Customer Account API — both remove this
// function entirely. Do not "fix" it piecemeal.
async function issueAccessToken(customer, db = null) {
  const numeric = Number(numericId(customer.id));

  const setPassword = async (password) => {
    await adminRest(`customers/${numericId(customer.id)}.json`, {
      method: 'PUT',
      body: JSON.stringify({
        customer: { id: numeric, password, password_confirmation: password },
      }),
    });
  };

  const exchange = async (password) => {
    const data = await storefrontGraphql(
      `mutation login($input: CustomerAccessTokenCreateInput!) {
         customerAccessTokenCreate(input: $input) {
           customerAccessToken { accessToken expiresAt }
           customerUserErrors { code message }
         }
       }`,
      { input: { email: customer.email, password } },
    );
    return data?.customerAccessTokenCreate;
  };

  // 1. Reuse the password we already hold, so this login does NOT invalidate other sessions.
  const stored = await customerPassword.load(db, customer.id).catch(() => null);
  if (stored) {
    const result = await exchange(stored);
    if (result?.customerAccessToken?.accessToken) return result.customerAccessToken;
    // Out of sync — someone changed the password in the admin, or the record is stale. Fall through
    // and rotate, which is self-healing.
  }

  // 2. No usable password: mint one, set it on Shopify, and keep it for next time. This is the step
  //    that signs the customer out on every other device, so it says so in the log -- a missing key
  //    turns it from a once-per-customer event into every single login.
  console.warn(
    customerPassword.configured()
      ? `login: resetting the Shopify password for ${customer.id} (${stored ? 'stored one rejected' : 'none stored'}); other sessions end`
      : 'login: CUSTOMER_PASSWORD_KEY is not set -- every login resets the password and signs the customer out on other devices',
  );
  const password = customerPassword.generate();
  await setPassword(password);
  await customerPassword.save(db, customer.id, password).catch(() => false);

  const result = await exchange(password);
  if (!result?.customerAccessToken?.accessToken) {
    throw new Error(result?.customerUserErrors?.[0]?.message || 'Could not create a session');
  }
  return result.customerAccessToken;
}

// REST for the same reason as the password rotation: GraphQL's CustomerInput has
// no password field, and a customer with no password can never be issued a
// storefront access token.
// Where the account came from, as Shopify customer tags. Answers "which page converted?" in the
// Shopify admin with no extra tooling — customers are filterable by tag, so `page:/products/x` is a
// segment you can read the day after launch.
//
// Tags are sanitised because Shopify splits a tag string on COMMAS: an unescaped comma in a path
// would silently become two tags. Length is capped at 255 by Shopify; 120 leaves room and keeps the
// admin readable.
const asTag = (prefix, value) => {
  const clean = String(value || '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return clean ? `${prefix}:${clean}` : null;
};

function signupTags({ signupPath, signupSource, acceptsMarketing, utms }) {
  return [
    'signup:web',
    asTag('page', signupPath),
    asTag('source', signupSource),
    // The campaign, if one brought them here. `page` and `source` answer which screen converted;
    // only this answers which spend earned the account, and it can be a click from weeks ago.
    ...attribution.asCustomerTags(utms),
    // WhatsApp has no consent field in Shopify — it is not a Shopify channel. A tag is what any
    // WhatsApp provider (WATI, Interakt, Gupshup) segments on, so the opt-in is recorded here and
    // the provider syncs from it.
    acceptsMarketing ? 'whatsapp:opted-in' : 'whatsapp:opted-out',
  ].filter(Boolean);
}

async function create({
  firstName,
  lastName,
  email,
  mobile91,
  acceptsMarketing,
  prize,
  signupPath,
  signupSource,
  utms,
  db = null,
}) {
  const password = crypto.randomBytes(PASSWORD_BYTES).toString('hex');
  const consentedAt = new Date().toISOString();

  const body = await adminRest('customers.json', {
    method: 'POST',
    body: JSON.stringify({
      customer: {
        first_name: firstName,
        last_name: lastName || '',
        email,
        phone: `+${mobile91}`,
        password,
        password_confirmation: password,
        verified_email: true,
        tags: signupTags({ signupPath, signupSource, acceptsMarketing, utms }).join(', '),

        // Email and SMS are real Shopify consent records, not tags — Shopify Email, Flow and any
        // SMS app read these, and marketing to a customer whose state is not "subscribed" is what
        // gets a sending domain blocked. consent_collected_from is OTHER because the opt-in happened
        // on our storefront, not in Shopify's own checkout.
        email_marketing_consent: {
          state: acceptsMarketing ? 'subscribed' : 'not_subscribed',
          opt_in_level: 'single_opt_in',
          consent_updated_at: consentedAt,
        },
        sms_marketing_consent: {
          state: acceptsMarketing ? 'subscribed' : 'not_subscribed',
          opt_in_level: 'single_opt_in',
          consent_updated_at: consentedAt,
          consent_collected_from: 'OTHER',
        },
        // Recorded on the customer so support can see what was promised, and so the same account
        // cannot re-scratch by clearing localStorage.
        //
        // A LIST, not a single value, and holding the CODE ALONE. It was `off_250|MATERIAL250` in
        // one text field, which meant anyone reading it in the admin had to know the format, and a
        // second win would have overwritten the first. `list.single_line_text_field` shows one code
        // per row in the Shopify admin, is filterable, and has somewhere to put the next one.
        ...(prize
          ? {
              metafields: [
                {
                  namespace: 'custom',
                  key: 'coupon_code',
                  value: JSON.stringify([prize.code]),
                  type: 'list.single_line_text_field',
                },
              ],
            }
          : {}),
      },
    }),
  });

  // Kept so the very first login reuses this password instead of rotating it.
  if (body?.customer?.id) {
    await customerPassword
      .save(db, `gid://shopify/Customer/${body.customer.id}`, password)
      .catch(() => false);
  }

  // The details are the ones we SENT, not Shopify's echo: the echo comes back with email, name and
  // phone blanked (see CUSTOMER_FIELDS), and a null email is what failed every signup's session.
  return body?.customer
    ? {
        id: `gid://shopify/Customer/${body.customer.id}`,
        email,
        firstName,
        lastName: lastName || '',
        phone: `+${mobile91}`,
      }
    : null;
}

// What the frontend's userSlice actually reads. Lucira's routes returned raw
// Shopify REST customers (snake_case) from one route and GraphQL customers
// (camelCase) from another, so `loginSuccess` reads both spellings of every field.
//
// `mobile` is the verified number on the SMS path (routes/auth-sms.js passes it in); on the email path
// it is whatever phone the account holds, in the same 91XXXXXXXXXX shape checkout strips "91" from.
function publicShape(customer, mobile91 = null) {
  return {
    id: customer.id,
    email: customer.email || '',
    first_name: customer.firstName || '',
    last_name: customer.lastName || '',
    mobile: mobile91 || String(customer.phone || '').replace(/\D/g, ''),
    name: [customer.firstName, customer.lastName].filter(Boolean).join(' ') || 'Customer',
  };
}

module.exports = { findByPhone, findByEmail, issueAccessToken, create, profile, publicShape, numericId, signupTags };
