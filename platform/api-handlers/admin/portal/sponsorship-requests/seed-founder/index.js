const {
  setPortalCors,
  sendError,
  portalAuth,
} = require('../../../../../../api/admin/portal/_portal.js');
const { seedFounderSponsorships } = require('../../../../../db/seed-founder-sponsorships.js');

module.exports = async (req, res) => {
  setPortalCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const auth = await portalAuth.requirePortal(req, res, 'leasing');
    if (!auth) return;
    const result = await seedFounderSponsorships({ actor: auth });
    return res.json({ ok: true, ...result });
  } catch (err) {
    sendError(res, err);
  }
};
