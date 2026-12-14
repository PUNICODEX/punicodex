const {
  setPortalCors,
  sendError,
  getRouteParam,
  portalAuth,
} = require('../../../../../../../api/admin/portal/_portal.js');
const studio = require('../../../../../../api/sponsorship-studio.js');

module.exports = async (req, res) => {
  setPortalCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!['GET', 'PUT', 'PATCH'].includes(req.method))
    return res.status(405).json({ error: 'Method not allowed' });
  try {
    const auth = await portalAuth.requirePortal(req, res, 'leasing');
    if (!auth) return;
    if (req.method === 'GET') {
      const threshold = Number(req.query.threshold) || studio.DEFAULT_TRAFFIC_THRESHOLD;
      return res.json({
        threshold,
        items: await studio.trafficEvidence(getRouteParam(req, 'id'), threshold),
      });
    }
    return res.json(await studio.adminSetTerms(getRouteParam(req, 'id'), req.body || {}, auth));
  } catch (err) {
    sendError(res, err);
  }
};
