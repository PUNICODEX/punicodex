const engagement = require('../../../platform/api/email-engagement');
const { runCron } = require('../_utils');

module.exports = runCron('cron/email-campaigns', { ttlMinutes: 15, nextRun: '10 minutes' })(
  async () => {
    const campaigns = await engagement.listCampaigns();
    const result = { checked: 0, sent: 0, failed: 0, completed: 0 };
    for (const campaign of campaigns.filter((item) => item.status === 'sending')) {
      const outcome = await engagement.processCampaign(campaign.id, { limit: 100 });
      result.checked++;
      result.sent += outcome.sent;
      result.failed += outcome.failed;
      if (outcome.status === 'completed') result.completed++;
    }
    return result;
  }
);
