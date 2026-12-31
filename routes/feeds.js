// The product feeds ad platforms fetch on a schedule:
//   GET /feeds/google.xml  Google Merchant Center   lib/googleFeed.js
//   GET /feeds/meta.xml    Meta catalog             lib/metaFeed.js
// Public on purpose: they list what the website already shows to anyone.
const { buildFeed } = require('../lib/googleFeed');
const { buildMetaFeed } = require('../lib/metaFeed');

module.exports = async function feedRoutes(fastify) {
  const serve = (path, name, build) =>
    fastify.get(path, async (request, reply) => {
      const { xml, count } = await build();
      request.log.info({ items: count }, `${name} feed built`);
      reply
        .header('Content-Type', 'application/xml; charset=utf-8')
        // For browsers and proxies. Cloudflare does not cache a Worker's own response, so each fetch
        // reads the catalogue from Shopify again -- fine for a few fetches a day.
        .header('Cache-Control', 'public, max-age=3600');
      return reply.send(xml);
    });

  serve('/google.xml', 'google', buildFeed);
  serve('/meta.xml', 'meta', buildMetaFeed);
};
