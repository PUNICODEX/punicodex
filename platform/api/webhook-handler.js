const { handleWebhook } = require('./stripe');
const { getBookingByToken } = require('./bookings');
const { getCreativePurchaseByStripeSessionId } = require('../db/scholars');
const { getPatronById } = require('./patron-service');

async function processWebhook(rawBody, signature) {
  const result = await handleWebhook(rawBody, signature);

  if (result && result.type === 'booking' && result.booking && !result.booking.replayed) {
    const booking = await getBookingByToken(result.booking.analytics_token);
    if (booking) {
      const { notifyUploadReady } = require('./email');
      await notifyUploadReady({
        email: booking.email,
        slotName: booking.slot_name,
        companyName: booking.company_name,
        bookingToken: booking.analytics_token,
        leaseMonths: booking.lease_months,
        siteSlug: booking.site_slug,
      }).catch(() => {});
    }
  }

  if (result && result.type === 'creative_purchase' && result.purchase) {
    const purchase = getCreativePurchaseByStripeSessionId(result.purchase.stripe_session_id);
    if (purchase?.licensee_email) {
      const { notifyCreativePurchaseReady } = require('./email');
      await notifyCreativePurchaseReady({
        email: purchase.licensee_email,
        assetId: purchase.asset_id,
        purchaseId: purchase.id,
      }).catch(() => {});
    }
  }

  if (result && result.type === 'patron' && result.patron) {
    const patron = await getPatronById(result.patron.id);
    if (patron?.email) {
      const { notifyPatronWelcome } = require('./email');
      await notifyPatronWelcome({
        email: patron.email,
        displayName: patron.display_name,
        templeId: patron.temple_id,
      }).catch(() => {});
      // Operational alert to the admin inbox; fire-and-forget like the
      // welcome email so an alert failure never fails the webhook.
      const { alertPatronSignup } = require('./digest-service');
      await alertPatronSignup(patron).catch(() => {});
    }
  }

  if (result && result.type === 'store_order' && result.order) {
    const { alertStoreOrderPaid } = require('./digest-service');
    await alertStoreOrderPaid(result.order).catch(() => {});
    const { fulfillStoreOrder } = require('./store-fulfillment');
    await fulfillStoreOrder(result.order).catch(() => {});
  }

  if (result && result.type === 'store_order_expired' && result.order) {
    const { recoverExpiredStoreOrder } = require('./checkout-recovery');
    await recoverExpiredStoreOrder({
      orderRef: result.order.order_ref,
      customerEmail: result.customerEmail,
    }).catch(() => {});
  }

  return result;
}

module.exports = { processWebhook };
