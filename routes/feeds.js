// GET /feeds/google.xml -- the product feed Google Merchant Center fetches once a day.
// Public on purpose: it lists what the website already shows to anyone. See lib/googleFeed.js.
const { buildFeed } = require('../lib/googleFeed');

module.exports = async function feedRoutes(fastify) {
  fastify.get('/google.xml', async (request, reply) => {
    const { xml, count } = await buildFeed();
    request.log.info({ items: count }, 'google feed built');
    reply
      .header('Content-Type', 'application/xml; charset=utf-8')
      // For browsers and proxies. Cloudflare does not cache a Worker's own response, so each fetch
      // reads the catalogue from Shopify again -- fine for one Google fetch a day.
      .header('Cache-Control', 'public, max-age=3600');
    return reply.send(xml);
  });
};
