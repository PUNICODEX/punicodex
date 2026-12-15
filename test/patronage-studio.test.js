const assert = require('node:assert');

process.env.STRIPE_SECRET_KEY = 'sk_test_patronage_studio';
process.env.PLATFORM_URL = 'https://punicodex.test';

const { prepareTestDb } = require('./helpers/test-db');
prepareTestDb(__filename);

const sessions = new Map();
let createCount = 0;
require.cache[require.resolve('stripe')] = {
  exports: () => ({
    checkout: {
      sessions: {
        create: async (config) => {
          createCount += 1;
          const session = {
            id: `cs_plan_${createCount}`,
            url: `https://checkout.stripe.test/plan/${createCount}`,
            status: 'open',
            payment_status: 'unpaid',
            config,
          };
          sessions.set(session.id, session);
          return session;
        },
        retrieve: async (id) => sessions.get(id),
      },
    },
    webhooks: { constructEvent: (payload) => JSON.parse(String(payload)) },
  }),
};

const { invoke } = require('./helpers/http');
const accountHandler = require('../api/account/[[...slug]].js');
const identity = require('../platform/api/identity');
const studio = require('../platform/api/patronage-studio');
const { markPatronPaid, getPatronById } = require('../platform/api/patron-service');

function cookies(headers) {
  const raw = String(headers['set-cookie'] || '');
  const session = raw.match(/punicodex_session=([^;]+)/)?.[1];
  const csrf = raw.match(/punicodex_csrf=([^;]+)/)?.[1];
  assert.ok(session && csrf);
  return { cookie: `punicodex_session=${session}; punicodex_csrf=${csrf}`, csrf };
}

async function run() {
  const email = 'patronage@example.com';
  const password = 'patronage-test-password';
  await identity.provisionIdentity({
    email,
    passwordHash: identity.passwordHash(password),
    status: 'active',
    verified: true,
  });
  const login = await invoke(accountHandler, 'POST', '/api/account/auth/login/', {
    params: { slug: ['auth', 'login'] },
    body: { email, password },
  });
  assert.strictEqual(login.status, 200, JSON.stringify(login.body));
  const auth = cookies(login.headers);
  const account = await identity.getAccountByEmail(email);
  const capabilities = await identity.getCapabilities(account.id);
  assert.ok(capabilities.includes('patron.subscribe'));

  const matches = await invoke(
    accountHandler,
    'GET',
    '/api/account/patronage/matches/?values=wisdom,victory',
    { params: { slug: ['patronage', 'matches'] }, headers: { cookie: auth.cookie } }
  );
  assert.strictEqual(matches.status, 200, JSON.stringify(matches.body));
  assert.ok(matches.body.items.length > 0);
  assert.strictEqual(matches.body.policy.checkoutModel, 'sequential_subscriptions');
  assert.strictEqual(matches.body.policy.monthlyCents, 500);
  assert.ok(matches.body.items.every((item) => item.remaining <= 20 && item.monthlyCents === 500));
  const searchable = await studio.matchTemples(account, { q: 'nike' });
  assert.ok(searchable.items.some((item) => item.templeId === 'nike'));
  const noResults = await studio.matchTemples(account, { q: 'no-such-temple-name' });
  assert.strictEqual(noResults.items.length, 0);

  const created = await invoke(accountHandler, 'POST', '/api/account/patronage/plans/', {
    params: { slug: ['patronage', 'plans'] },
    headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf },
    body: {
      templeIds: ['athena', 'nike'],
      displayName: 'Test Keeper',
      title: 'Lexicon Friend',
      message: 'For the restored names',
      socialPlatform: 'website',
      socialUrl: 'https://example.com',
    },
  });
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const plan = created.body.plan;
  assert.strictEqual(plan.total, 2);
  assert.strictEqual(plan.completed, 0);
  assert.deepStrictEqual(
    plan.items.map((item) => item.templeId),
    ['athena', 'nike']
  );

  await assert.rejects(
    () => studio.createPlan(account, { templeIds: ['athena'], displayName: 'Test Keeper' }),
    (err) => err.code === 'duplicate_patronage'
  );

  const first = await studio.checkoutNext(account, plan.id);
  assert.strictEqual(first.position, 1);
  assert.strictEqual(first.templeId, 'athena');
  assert.strictEqual(createCount, 1);
  const stripeConfig = sessions.get(first.sessionId).config;
  assert.strictEqual(stripeConfig.metadata.type, 'patron');
  assert.strictEqual(stripeConfig.metadata.patronage_plan_id, plan.id);
  assert.match(stripeConfig.success_url, /\/account\/patronage\/\?plan=/);
  assert.strictEqual(stripeConfig.line_items[0].price_data.unit_amount, 500);

  const reused = await studio.checkoutNext(account, plan.id);
  assert.strictEqual(reused.sessionId, first.sessionId);
  assert.strictEqual(createCount, 1, 'open Stripe session is reused');

  sessions.get(first.sessionId).status = 'expired';
  const renewed = await studio.checkoutNext(account, plan.id);
  assert.notStrictEqual(renewed.sessionId, first.sessionId);
  assert.strictEqual(createCount, 2, 'expired checkout is replaced immediately');

  await markPatronPaid(plan.items[0].patronId, 'sub_plan_athena', 'cus_plan', 500);
  const second = await studio.checkoutNext(account, plan.id);
  assert.strictEqual(second.position, 2);
  assert.strictEqual(second.templeId, 'nike');
  assert.strictEqual(createCount, 3);

  const during = (await studio.listPlans(account.id))[0];
  assert.strictEqual(during.completed, 1);
  assert.strictEqual(during.totalMonthlyCents, 500);

  await assert.rejects(
    () => studio.checkoutNext({ id: 'another-account' }, plan.id),
    (err) => err.code === 'plan_not_found'
  );

  const cancelled = await studio.cancelPlan(account.id, plan.id);
  assert.strictEqual(cancelled.status, 'cancelled');
  assert.strictEqual(cancelled.completed, 1);
  assert.strictEqual(cancelled.items[0].patronStatus, 'active');
  const pendingSecond = await getPatronById(plan.items[1].patronId);
  assert.strictEqual(pendingSecond.status, 'cancelled');

  await studio.ensureSchema();
  console.log(
    '  ✓ multi-temple patronage matching, durable plans, sequential checkout, session reuse, ownership, and cancellation passed'
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
