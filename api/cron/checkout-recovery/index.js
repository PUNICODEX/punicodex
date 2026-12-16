const { runCheckoutRecovery } = require('../../../platform/api/checkout-recovery');
const { runCron } = require('../_utils');

module.exports = runCron('cron/checkout-recovery', { ttlMinutes: 15, nextRun: '1 hour' })(
  async () => {
    return runCheckoutRecovery();
  }
);
