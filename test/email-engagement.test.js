const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.PLATFORM_URL = 'https://punicodex.com';
process.env.PUNICODEX_BCRYPT_ROUNDS = '4';
process.env.ADMIN_EMAIL = 'ops-test@punicodex.com';
process.env.EMAIL_PREFERENCES_SECRET = 'email-engagement-test-secret';

const { prepareTestDb } = require('./helpers/test-db');
prepareTestDb(__filename);

const sent = [];
const email = require('../platform/api/email');
email.sendEmail = async (message) => {
  sent.push(message);
  return { success: true, mocked: true };
};

const { invoke } = require('./helpers/http');
const operational = require('../platform/db/operational');
const engagement = require('../platform/api/email-engagement');
const recovery = require('../platform/api/checkout-recovery');
const identity = require('../platform/api/identity');
const studio = require('../platform/api/sponsorship-studio');
const alerts = require('../platform/api/digest-service');
const { createStoreOrder } = require('../platform/api/store-orders');
const { getSlotId } = require('./helpers/slots');
const accountHandler = require('../api/account/[[...slug]].js');
const preferencesHandler = require('../platform/api-handlers/root/email/preferences');
const unsubscribeHandler = require('../platform/api-handlers/root/email/unsubscribe');
const CATALOG = require('../store/products.json');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function messages(subject) {
  return sent.filter((message) => String(message.subject).includes(subject));
}

test('subscription is explicitly opted in, idempotent, and carries signed preference links', async () => {
  const first = await engagement.subscribe({ email: ' Fan@Example.com ', source: 'test' });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.delivery.success, true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].design, 'marketing');
  assert.ok(sent[0].unsubscribeUrl.includes('/api/email/unsubscribe/?token='));
  const duplicate = await engagement.subscribe({ email: 'fan@example.com' });
  assert.strictEqual(duplicate.alreadySubscribed, true);
  assert.strictEqual(sent.length, 1);
  const token = engagement.preferenceToken('fan@example.com');
  const preferences = await engagement.preferencesForToken(token);
  assert.strictEqual(preferences.subscribed, true);
  assert.strictEqual(await engagement.preferencesForToken(`${token}x`), null);
});

test('one-click unsubscribe and preference restoration update the durable subscription', async () => {
  const token = engagement.preferenceToken('fan@example.com');
  const html = await invoke(
    unsubscribeHandler,
    'GET',
    `/api/email/unsubscribe/?token=${encodeURIComponent(token)}`
  );
  assert.strictEqual(html.status, 200);
  assert.match(html.body, /You are unsubscribed/);
  assert.strictEqual((await engagement.preferencesForToken(token)).subscribed, false);
  const restored = await invoke(preferencesHandler, 'PUT', '/api/email/preferences/', {
    body: { token, subscribed: true },
  });
  assert.strictEqual(restored.status, 200);
  assert.strictEqual(restored.body.subscribed, true);
  const fetched = await invoke(
    preferencesHandler,
    'GET',
    `/api/email/preferences/?token=${encodeURIComponent(token)}`
  );
  assert.strictEqual(fetched.body.subscribed, true);
});

test('Herald preview and batch campaigns exclude opt-outs and never duplicate deliveries', async () => {
  await engagement.subscribe({ email: 'second@example.com' });
  await engagement.subscribe({ email: 'optout@example.com' });
  await engagement.setPreferencesForToken(engagement.preferenceToken('optout@example.com'), false);
  const input = {
    title: 'The Restoration Files — a new chapter',
    subject: 'A new chapter in the Unicode Herald',
    bodyText:
      'A new scholarly release is here.\n\nDiscover the names, evidence, and stories behind it.',
    releaseUrl: 'https://punicodex.com/herald/',
  };
  const preview = await engagement.previewCampaign(input, 'ops-test@punicodex.com');
  assert.strictEqual(preview.success, true);
  assert.match(sent.at(-1).subject, /^\[Preview]/);
  const campaign = await engagement.createCampaign(input, 'curator@punicodex.com');
  const firstBatch = await engagement.processCampaign(campaign.id, { limit: 1 });
  assert.strictEqual(firstBatch.sent, 1);
  assert.strictEqual(firstBatch.status, 'sending');
  const secondBatch = await engagement.processCampaign(campaign.id, { limit: 1 });
  assert.strictEqual(secondBatch.sent, 1);
  assert.strictEqual(secondBatch.status, 'completed');
  const releaseMessages = messages(input.subject).filter(
    (message) => message.design === 'marketing' && !message.subject.startsWith('[Preview]')
  );
  const recipients = new Set(releaseMessages.map((message) => message.to));
  assert.deepStrictEqual(recipients, new Set(['fan@example.com', 'second@example.com']));
  const before = sent.length;
  await engagement.processCampaign(campaign.id);
  assert.strictEqual(sent.length, before, 'campaign replay must not resend');
});

test('account activation sends the welcome and admin alert; first downloads alert once', async () => {
  const registration = await identity.register({
    email: 'member@example.com',
    password: 'a-secure-password',
  });
  const activation = await invoke(accountHandler, 'POST', '/api/account/auth/set-password/', {
    body: { token: registration.token, password: 'a-secure-password' },
    params: { slug: ['auth', 'set-password'] },
  });
  assert.strictEqual(activation.status, 200);
  assert.strictEqual(activation.body.purpose, 'activate');
  assert.strictEqual(activation.body.account.status, 'active');
  assert.ok(
    messages('Welcome to PuniCodex').some((message) => message.to === 'member@example.com')
  );
  assert.ok(
    messages('New PuniCodex Account').some((message) => message.to === 'ops-test@punicodex.com')
  );

  const manifest = require('../assets/ai-commons/manifest.json');
  const assetId = manifest.items[0].id;
  const payload = { assetId };
  const headers = {
    authorization: `Bearer ${activation.body.token}`,
    'x-csrf-token': activation.body.csrfToken,
  };
  const first = await invoke(accountHandler, 'POST', '/api/account/downloads/', {
    body: payload,
    headers,
    params: { slug: ['downloads'] },
  });
  assert.strictEqual(first.status, 201);
  const second = await invoke(accountHandler, 'POST', '/api/account/downloads/', {
    body: payload,
    headers,
    params: { slug: ['downloads'] },
  });
  assert.strictEqual(second.status, 201);
  assert.strictEqual(messages('Commons download').length, 1, 'repeat downloads do not spam admin');
});

test('sponsorship submission acknowledges the sponsor and alerts the review queue', async () => {
  const account = await identity.getAccountByEmail('member@example.com');
  const result = await studio.createRequest(account, {
    businessName: 'Test Legal Services',
    industry: 'legal-justice',
    pricingPreference: 'price_on_request',
    items: [
      {
        templeId: 'hermes',
        slotId: getSlotId(__filename, 'hermes', 2),
        customHeading: 'Evidence-led counsel',
        customSubtitle: 'Careful advice for consequential decisions',
      },
    ],
  });
  assert.ok(result.request.publicId);
  assert.ok(messages(`Sponsorship request ${result.request.publicId} received`).length === 1);
  assert.ok(
    messages(`Sponsorship request ${result.request.publicId} — Test Legal Services`).length === 1
  );
});

test('checkout recovery is single-shot; expired sessions capture email and close', async () => {
  const product = CATALOG.products.find(
    (item) => item.printfulProductId && Object.keys(item.printfulVariants || {}).length
  );
  const variantLabel = Object.keys(product.printfulVariants)[0];
  const { order } = await createStoreOrder({
    productId: product.id,
    variantLabel,
    email: 'recover@example.com',
  });
  await operational.run(
    "UPDATE store_orders SET created_at = '2026-01-01 00:00:00' WHERE id = $1",
    [order.id]
  );
  const now = new Date('2026-01-01T04:00:00Z');
  const result = await recovery.runCheckoutRecovery({ now });
  assert.strictEqual(result.sent, 1);
  assert.ok(messages(`Complete your PuniCodex order ${order.order_ref}`).length === 1);
  await recovery.runCheckoutRecovery({ now });
  assert.ok(messages(`Complete your PuniCodex order ${order.order_ref}`).length === 1);

  const pending = await createStoreOrder({ productId: product.id, variantLabel });
  const expired = await recovery.recoverExpiredStoreOrder({
    orderRef: pending.order.order_ref,
    customerEmail: 'expired@example.com',
  });
  assert.strictEqual(expired.sent, true);
  const closed = await operational.get(
    'SELECT status, customer_email FROM store_orders WHERE id = $1',
    [pending.order.id]
  );
  assert.strictEqual(closed.status, 'cancelled');
  assert.strictEqual(closed.customer_email, 'expired@example.com');

  const paid = await createStoreOrder({
    productId: product.id,
    variantLabel,
    email: 'paid@example.com',
  });
  await operational.run("UPDATE store_orders SET status = 'paid' WHERE id = $1", [paid.order.id]);
  assert.deepStrictEqual(await recovery.sendRecovery({ ...paid.order, status: 'paid' }), {
    sent: false,
    skipped: true,
  });
});

test('paid order and admin security alerts are deduplicated where required', async () => {
  const order = {
    order_ref: 'SO-TEST-ALERT-1',
    product_name: 'Test Cap',
    quantity: 1,
    gross_cents: 2800,
    customer_email: 'buyer@example.com',
  };
  await alerts.alertStoreOrderPaid(order);
  await alerts.alertStoreOrderPaid(order);
  assert.strictEqual(messages('New store order SO-TEST-ALERT-1').length, 1);
  await alerts.alertAdminLogin({ email: 'admin@punicodex.com', role: 'superadmin' });
  assert.strictEqual(messages('Admin portal login').length, 1);
  await alerts.alertAdminLockout('deadbeefdeadbeef');
  await alerts.alertAdminLockout('deadbeefdeadbeef');
  assert.strictEqual(messages('Admin portal account locked').length, 1);
});

test('public preference UI and campaign/recovery routes are present', async () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'email', 'preferences', 'index.html'),
    'utf8'
  );
  assert.ok(html.includes('role="switch"'));
  assert.ok(!html.includes('analytics-beacon'));
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  for (const route of ['/api/cron/checkout-recovery', '/api/cron/email-campaigns']) {
    assert.ok(
      config.crons.some((cron) => cron.path === route),
      `${route} is scheduled`
    );
  }
  const rootRouter = require('../api/[[...slug]].js');
  assert.ok(rootRouter.matchRoute(['email', 'preferences']));
  assert.ok(rootRouter.matchRoute(['email', 'unsubscribe']));
  const adminRouter = require('../api/admin/[[...slug]].js');
  assert.ok(adminRouter.matchRoute(['portal', 'newsletter', 'campaigns']));
});

(async () => {
  let failed = 0;
  console.log('\n▸ Email Engagement Tests\n');
  for (const item of tests) {
    try {
      await item.fn();
      console.log(`  ✓ ${item.name}`);
    } catch (error) {
      failed++;
      console.error(`  ✗ ${item.name}\n    ${error.stack || error.message}`);
    }
  }
  console.log(`\nEmail Engagement: ${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
