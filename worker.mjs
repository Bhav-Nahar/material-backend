/**
 * Cloudflare Workers entry. index.js stays the Node/Fastify entry; both serve the same routes.
 *
 * WHY A FASTIFY-SHAPED LAYER INSTEAD OF PORTING THE ROUTES. routes/*.js are the code that moves
 * money and signs people in, and each is tested and commented the way it is for reasons (see
 * payment.js). They use a small, fixed slice of Fastify: register with a prefix, get/post/put/
 * patch/delete, a preHandler hook or option, decorate, request.{body,query,headers,cookies,log},
 * and reply.{code,header,send,setCookie,clearCookie}. Implementing that slice here -- ~200 lines,
 * read once -- leaves every route file unchanged, so the Worker runs the same code Node does.
 *
 * WHAT CHANGES ON WORKERS, and where:
 *   Mongo       -> D1, through lib/d1Collections.js (`fastify.mongo.db` keeps its shape).
 *   rate limit  -> the RATE_LIMITER binding, per client IP (was @fastify/rate-limit, in memory).
 *   SMS limit   -> stored in D1 (lib/smsThrottle.js checkStored/recordStored).
 *   CORS        -> handled below, same rules as @fastify/cors with `credentials: true`.
 *   guest wishlist TTL -> the daily cron in `scheduled` (was a Mongo TTL index).
 */
import authPlugin from './lib/auth.js';
import authRoutes from './routes/auth.js';
import wishlistRoutes from './routes/wishlist.js';
import cartRoutes from './routes/cart.js';
import customerRoutes from './routes/customer.js';
import paymentRoutes from './routes/payment.js';
import feedRoutes from './routes/feeds.js';
import d1 from './lib/d1Collections.js';
import emailOtp from './lib/emailOtp.js';

const REQUIRED_ENV = [
  'SHOPIFY_STORE_DOMAIN',
  'SHOPIFY_STOREFRONT_TOKEN',
  // Login is email OTP (lib/emailOtp.js). In production a missing Resend key means nobody can log
  // in, so here it is required rather than a warning. MSG91 is not, while routes/auth-sms.js is off.
  'RESEND_API_KEY',
  'OTP_PROOF_SECRET',
  // Without it the per-customer Shopify password cannot be stored, so EVERY login resets it -- and a
  // password reset ends every other session: signing in on a phone signs you out on the laptop
  // (lib/customerPassword.js). Nothing fails loudly, which is why it is listed here.
  'CUSTOMER_PASSWORD_KEY',
];

const GUEST_WISHLIST_DAYS = 180;

/* ------------------------------------------------------------------ the Fastify-shaped app */

const SKIP_OVERRIDE = Symbol.for('skip-override'); // what fastify-plugin sets on a plugin

const stripSlash = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

function createApp(db) {
  const routes = new Map(); // "METHOD /path" -> { handler, hooks: [] }

  const root = {
    mongo: { db, connected: true },
    decorate(name, value) {
      root[name] = value;
    },
    decorateRequest() {},
  };

  // A context is a prefix plus the preHandler hooks registered inside it. Decorations live on
  // `root` and are shared, as fastify-plugin makes them.
  const contextFor = (prefix, parentHooks) => {
    const hooks = [...parentHooks];
    const ctx = Object.create(root);
    ctx.addHook = (name, fn) => {
      if (name !== 'preHandler') throw new Error(`worker: hook ${name} is not supported`);
      hooks.push(fn);
    };
    ctx.register = async (plugin, opts = {}) => {
      if (plugin[SKIP_OVERRIDE]) return plugin(root, opts);
      return plugin(contextFor(prefix + (opts.prefix || ''), hooks), opts);
    };
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      ctx[method] = (path, optsOrHandler, maybeHandler) => {
        const handler = maybeHandler || optsOrHandler;
        const pre = maybeHandler ? [].concat(optsOrHandler?.preHandler || []) : [];
        // Snapshot: hooks added to this context later still apply, as in Fastify, because routes
        // here are registered after their plugin's addHook calls.
        routes.set(`${method.toUpperCase()} ${stripSlash(prefix + path)}`, {
          handler,
          hooks: () => [...hooks, ...pre],
        });
      };
    }
    return ctx;
  };

  return { root, routes, top: contextFor('', []) };
}

/* ------------------------------------------------------------------ request / reply adapters */

const parseCookies = (header = '') =>
  Object.fromEntries(
    header
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf('=');
        return i < 0 ? [p, ''] : [p.slice(0, i), decodeURIComponent(p.slice(i + 1))];
      }),
  );

function serializeCookie(name, value, o = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (o.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(o.maxAge)}`);
  if (o.expires) parts.push(`Expires=${new Date(o.expires).toUTCString()}`);
  parts.push(`Path=${o.path || '/'}`);
  if (o.httpOnly) parts.push('HttpOnly');
  if (o.secure) parts.push('Secure');
  if (o.sameSite) {
    const s = String(o.sameSite).toLowerCase();
    parts.push(`SameSite=${s === 'none' ? 'None' : s === 'strict' ? 'Strict' : 'Lax'}`);
  }
  return parts.join('; ');
}

const log = {
  info: (obj, msg) => console.log(msg ?? '', obj ?? ''),
  warn: (obj, msg) => console.warn(msg ?? '', obj ?? ''),
  error: (obj, msg) => console.error(msg ?? '', obj ?? ''),
};

function makeReply() {
  const reply = {
    statusCode: 200,
    headers: new Headers(),
    payload: undefined,
    sent: false,
    code(n) {
      reply.statusCode = n;
      return reply;
    },
    status(n) {
      return reply.code(n);
    },
    header(k, v) {
      reply.headers.set(k, String(v));
      return reply;
    },
    send(payload) {
      reply.payload = payload;
      reply.sent = true;
      return reply;
    },
    setCookie(name, value, opts) {
      reply.headers.append('Set-Cookie', serializeCookie(name, value, opts));
      return reply;
    },
    clearCookie(name, opts = {}) {
      reply.headers.append(
        'Set-Cookie',
        serializeCookie(name, '', { ...opts, maxAge: 0, expires: new Date(0) }),
      );
      return reply;
    },
  };
  return reply;
}

const json = (status, body, headers = new Headers()) => {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
};

/* ------------------------------------------------------------------ CORS (as @fastify/cors) */

const allowedOrigins = (env) =>
  (env.CORS_ORIGINS || 'http://localhost:3000')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const h = new Headers();
  if (origin && allowedOrigins(env).includes(origin)) {
    h.set('Access-Control-Allow-Origin', origin);
    h.set('Access-Control-Allow-Credentials', 'true');
    h.append('Vary', 'Origin');
  }
  return h;
}

function preflight(request, env) {
  const h = corsHeaders(request, env);
  if (h.has('Access-Control-Allow-Origin')) {
    h.set('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, PATCH, OPTIONS');
    const asked = request.headers.get('Access-Control-Request-Headers');
    if (asked) h.set('Access-Control-Allow-Headers', asked);
    h.set('Access-Control-Max-Age', '600');
  }
  return new Response(null, { status: 204, headers: h });
}

/* ------------------------------------------------------------------ boot (once per isolate) */

let booted = null;

function boot(env) {
  if (booted) return booted;
  booted = (async () => {
    const db = d1.d1Db(env.DB);
    const { root, routes, top } = createApp(db);

    await top.register(authPlugin);

    // Reports the dependencies, as index.js does -- with D1 in place of Atlas, plus the config.
    top.get('/health', async () => {
      const store = await Promise.race([
        db.command({ ping: 1 }).then(() => 'ok', (err) => `unreachable: ${String(err.message).slice(0, 90)}`),
        new Promise((r) => setTimeout(() => r('unreachable: timed out after 3s'), 3000)),
      ]);
      const missing = REQUIRED_ENV.filter((k) => !env[k]);
      // Admin access: a fixed shpat_ token, or the pair that mints one (lib/adminToken.js).
      if (!env.SHOPIFY_ADMIN_TOKEN && !(env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET)) {
        missing.push('SHOPIFY_ADMIN_TOKEN (or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET)');
      }
      return {
        status: store === 'ok' && !missing.length ? 'ok' : 'degraded',
        store,
        ...(missing.length ? { missingEnv: missing } : {}),
        timestamp: new Date().toISOString(),
      };
    });

    await top.register(authRoutes, { prefix: '/api/auth' });
    await top.register(wishlistRoutes, { prefix: '/api/wishlist' });
    await top.register(cartRoutes, { prefix: '/api/cart' });
    await top.register(customerRoutes, { prefix: '/api/customer' });
    await top.register(paymentRoutes, { prefix: '/api/payment' });
    await top.register(feedRoutes, { prefix: '/feeds' });

    // Same warning index.js prints at boot, for the same reason: a backdoor nobody remembers.
    if (emailOtp.testOtpEnabled()) {
      console.warn(
        `TEST OTP IS ACTIVE for ${[...emailOtp.TEST_EMAILS].join(', ')} -- clear TEST_OTP_EMAILS before this is public.`,
      );
    }
    return { root, routes };
  })();
  booted.catch(() => {
    booted = null; // a failed boot is retried on the next request rather than cached
  });
  return booted;
}

/* ------------------------------------------------------------------ the Worker */

async function handle(request, env) {
  if (request.method === 'OPTIONS') return preflight(request, env);
  const cors = corsHeaders(request, env);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.RATE_LIMITER) {
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    if (!success) {
      cors.set('Retry-After', '60');
      return json(
        429,
        { statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded, retry in 1 minute' },
        cors,
      );
    }
  }

  const { routes } = await boot(env);
  const url = new URL(request.url);
  const path = stripSlash(url.pathname);
  const route = routes.get(`${request.method} ${path}`);
  if (!route) {
    return json(
      404,
      { message: `Route ${request.method}:${url.pathname} not found`, error: 'Not Found', statusCode: 404 },
      cors,
    );
  }

  // Body: JSON only, and an empty JSON body is {} (index.js's content-type parser, same reason).
  let body;
  const type = request.headers.get('Content-Type') || '';
  if (type.includes('application/json')) {
    const text = await request.text();
    if (!text.trim()) body = {};
    else {
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { statusCode: 400, error: 'Bad Request', message: 'Body is not valid JSON' }, cors);
      }
    }
  }

  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries([...request.headers].map(([k, v]) => [k.toLowerCase(), v])),
    query: Object.fromEntries(url.searchParams),
    cookies: parseCookies(request.headers.get('Cookie') || ''),
    body,
    ip,
    customer: null,
    log,
  };
  const reply = makeReply();

  try {
    for (const hook of route.hooks()) {
      await hook(req, reply);
      if (reply.sent) break;
    }
    if (!reply.sent) {
      const result = await route.handler(req, reply);
      if (!reply.sent && result !== undefined && result !== reply) reply.send(result);
    }
  } catch (err) {
    console.error(`${request.method} ${url.pathname} failed`, err?.stack || err);
    const status = err?.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    for (const [k, v] of cors) reply.headers.set(k, v);
    return json(
      status,
      { statusCode: status, error: status === 500 ? 'Internal Server Error' : 'Error', message: err?.message || 'Error' },
      reply.headers,
    );
  }

  for (const [k, v] of cors) reply.headers.set(k, v);
  const payload = reply.payload;
  if (payload === undefined || payload === null) return new Response(null, { status: reply.statusCode, headers: reply.headers });
  if (typeof payload === 'string') {
    if (!reply.headers.has('Content-Type')) reply.headers.set('Content-Type', 'text/plain; charset=utf-8');
    return new Response(payload, { status: reply.statusCode, headers: reply.headers });
  }
  return json(reply.statusCode, payload, reply.headers);
}

export default {
  fetch: handle,

  // Daily housekeeping the Mongo TTL indexes used to do: guest wishlists go after 180 days untouched,
  // OTP counters after a day (they only ever look back 24h), and email codes once expired (they are
  // also refused on read once past expiresAt; this only clears the rows).
  async scheduled(_event, env) {
    const days = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM docs WHERE coll = 'wishlists' AND json_extract(data, '$.sessionId') IS NOT NULL AND updated_at < ?`,
      ).bind(days(GUEST_WISHLIST_DAYS)),
      env.DB.prepare(`DELETE FROM docs WHERE coll = 'sms_throttle' AND updated_at < ?`).bind(days(2)),
      env.DB.prepare(
        `DELETE FROM docs WHERE coll = 'email_otps' AND json_extract(data, '$.expiresAt') < ?`,
      ).bind(new Date().toISOString()),
    ]);
  },
};

// For tests.
export { createApp, serializeCookie, parseCookies, handle };
