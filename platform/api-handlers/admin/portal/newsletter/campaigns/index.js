const {
  setPortalCors,
  sendError,
  portalAuth,
} = require('../../../../../../api/admin/portal/_portal.js');
const engagement = require('../../../../../api/email-engagement');
const { logAction } = require('../../../../../api/admin-actions');

module.exports = async (req, res) => {
  setPortalCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const auth = await portalAuth.requirePortal(req, res, 'leasing');
    if (!auth) return;
    if (req.method === 'GET') return res.json({ items: await engagement.listCampaigns() });

    const body = req.body || {};
    if (body.campaignId) {
      return res.json(await engagement.processCampaign(body.campaignId, { limit: body.limit }));
    }
    if (body.preview === true) {
      const recipient = process.env.ADMIN_EMAIL || auth.user?.email;
      const result = await engagement.previewCampaign(body, recipient);
      if (!result.success) return res.status(502).json({ error: result.error });
      return res.json({ ok: true, preview: true, recipient, delivery: result });
    }
    if (body.confirmed !== true) {
      return res.status(400).json({ error: 'Preview the campaign and set confirmed to send it.' });
    }
    const campaign = await engagement.createCampaign(body, auth.user?.email || null);
    const result = await engagement.processCampaign(campaign.id, { limit: body.limit });
    await logAction({
      adminUserId: auth.user?.id ?? null,
      action: 'portal.newsletter.campaign',
      target: `email_campaign:${campaign.id}`,
      meta: { subject: campaign.subject, sent: result.sent, failed: result.failed },
    });
    return res.json({ ok: true, campaign, result });
  } catch (err) {
    return sendError(res, err);
  }
};
