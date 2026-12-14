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
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const auth = await portalAuth.requirePortal(req, res, 'leasing');
    if (!auth) return;
    return res.json(
      await studio.adminReviewRequest(getRouteParam(req, 'id'), req.body || {}, auth)
    );
  } catch (err) {
    sendError(res, err);
  }
};
