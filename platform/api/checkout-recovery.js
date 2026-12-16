const operational = require('../db/operational');
const { getDb } = require('../db/connection');
const { migrate: migrateStoreOrders } = require('../db/migrate-store-orders');
const { runMigration: migrateStoreOrdersPg } = require('../db/migrate-store-orders-pg');
const { claimDigestEntry, releaseDigestEntry } = require('./digest-service');
const email = require('./email');

const PLATFORM_URL = process.env.PLATFORM_URL || 'https://punicodex.com';
let schemaPromise = null;

function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (operational.isPostgres()) await migrateStoreOrdersPg();
      else migrateStoreOrders(getDb());
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

function recoveryUrl(order) {
  if (order.creator_product_id)
    return `${PLATFORM_URL}/store/?order=${encodeURIComponent(order.order_ref)}`;
  const productId = String(order.product_id || '');
  const split = productId.lastIndexOf('-');
  if (split < 1) return `${PLATFORM_URL}/store/merch/`;
  const temple = productId.slice(0, split);
  const kind = productId.slice(split + 1);
  return `${PLATFORM_URL}/store/merch/${encodeURIComponent(temple)}/${encodeURIComponent(kind)}/?order=${encodeURIComponent(order.order_ref)}`;
}

async function sendRecovery(order) {
  if (order?.status !== 'pending_payment' || !order.customer_email) {
    return { sent: false, skipped: true };
  }
  const claimed = await claimDigestEntry('checkout-recovery', order.order_ref, 'first');
  if (!claimed) return { sent: false, skipped: true };
  try {
    const result = await email.notifyCheckoutRecovery({
      email: order.customer_email,
      order,
      recoveryUrl: recoveryUrl(order),
    });
    if (!result.success) throw new Error(result.error || 'Recovery delivery failed');
    return { sent: true };
  } catch (error) {
    await releaseDigestEntry('checkout-recovery', order.order_ref, 'first');
    throw error;
  }
}

async function runCheckoutRecovery({ now = new Date(), limit = 100 } = {}) {
  await ensureSchema();
  const cutoff = new Date(now.getTime() - 2 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  const oldest = new Date(now.getTime() - 48 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  const orders = await operational.all(
    `SELECT * FROM store_orders
      WHERE status = 'pending_payment' AND customer_email IS NOT NULL AND customer_email <> ''
        AND created_at <= $1 AND created_at >= $2
      ORDER BY created_at ASC LIMIT $3`,
    [cutoff, oldest, Math.max(1, Math.min(500, Number(limit) || 100))]
  );
  const result = { checked: orders.length, sent: 0, skipped: 0, failed: 0 };
  for (const order of orders) {
    try {
      const outcome = await sendRecovery(order);
      if (outcome.sent) result.sent++;
      else result.skipped++;
    } catch (error) {
      console.error(`[checkout-recovery] ${order.order_ref}: ${error.message}`);
      result.failed++;
    }
  }
  return result;
}

async function recoverExpiredStoreOrder({ orderRef, customerEmail = null }) {
  await ensureSchema();
  const order = await operational.get('SELECT * FROM store_orders WHERE order_ref = $1', [
    orderRef,
  ]);
  if (order?.status !== 'pending_payment') return { sent: false, skipped: true };
  const recipient = order.customer_email || customerEmail;
  if (!recipient) return { sent: false, skipped: true };
  if (!order.customer_email && customerEmail) order.customer_email = customerEmail;
  const outcome = await sendRecovery(order);
  await operational.run(
    "UPDATE store_orders SET customer_email = $2, status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending_payment'",
    [recipient, order.id]
  );
  return outcome;
}

module.exports = { runCheckoutRecovery, recoverExpiredStoreOrder, sendRecovery, recoveryUrl };
