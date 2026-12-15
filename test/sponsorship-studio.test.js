const assert = require('node:assert');

process.env.ADMIN_PASSWORD = 'sponsorship-studio-test-admin';
process.env.PUNICODEX_BCRYPT_ROUNDS = '4';
process.env.STRIPE_SECRET_KEY = 'sk_test_sponsorship_studio';

const { prepareTestDb } = require('./helpers/test-db');
prepareTestDb(__filename);

const stripePath = require.resolve('stripe');
const stripeSessionState = {
  id: 'cs_test_studio',
  status: 'open',
  payment_status: 'unpaid',
  url: 'https://checkout.stripe.test/studio',
};
let stripeCreateCount = 0;
require.cache[stripePath] = {
  id: stripePath,
  filename: stripePath,
  loaded: true,
  exports: () => ({
    checkout: {
      sessions: {
        create: async () => {
          stripeCreateCount += 1;
          return { id: stripeSessionState.id, url: stripeSessionState.url };
        },
        retrieve: async () => ({ ...stripeSessionState }),
      },
    },
    webhooks: { constructEvent: (payload) => JSON.parse(String(payload)) },
  }),
};

const sharp = require('sharp');
const { invoke, adminHeader } = require('./helpers/http');
const accountHandler = require('../api/account/[[...slug]].js');
const adminLogin = require('../platform/api-handlers/admin/portal/login/index.js');
const termsHandler = require('../platform/api-handlers/admin/portal/sponsorship-requests/[id]/terms/index.js');
const reviewHandler = require('../platform/api-handlers/admin/portal/sponsorship-requests/[id]/review/index.js');
const identity = require('../platform/api/identity');
const studio = require('../platform/api/sponsorship-studio');
const { getSlots, getBookingById, markBookingPaid } = require('../platform/api/bookings');

function centralCookies(headers) {
  const raw = String(headers['set-cookie'] || '');
  const session = raw.match(/punicodex_session=([^;]+)/)?.[1];
  const csrf = raw.match(/punicodex_csrf=([^;]+)/)?.[1];
  assert.ok(session && csrf);
  return { cookie: `punicodex_session=${session}; punicodex_csrf=${csrf}`, csrf };
}

async function run() {
  const password = 'studio-test-password';
  await identity.provisionIdentity({
    email: 'studio@example.com',
    passwordHash: identity.passwordHash(password),
    status: 'active',
    verified: true,
  });
  const login = await invoke(accountHandler, 'POST', '/api/account/auth/login/', {
    params: { slug: ['auth', 'login'] },
    body: { email: 'studio@example.com', password },
  });
  assert.strictEqual(login.status, 200, JSON.stringify(login.body));
  const auth = centralCookies(login.headers);

  const matched = await invoke(
    accountHandler,
    'GET',
    '/api/account/sponsorship/matches/?businessName=Athena%20Design&industry=Design&keywords=craft,wisdom',
    {
      params: { slug: ['sponsorship', 'matches'] },
      headers: { cookie: auth.cookie },
    }
  );
  assert.strictEqual(matched.status, 200, JSON.stringify(matched.body));
  assert.ok(matched.body.items.length > 0);
  assert.strictEqual(matched.body.policy.model, 'complimentary');
  assert.strictEqual(matched.body.engine.model, 'canonical-resonance-v2');
  assert.ok(matched.body.engine.flagshipCount > 500);
  assert.ok(matched.body.profile.industries.length > 0);
  assert.ok(matched.body.items[0].fitScore >= 1 && matched.body.items[0].fitScore <= 99);
  assert.ok(Array.isArray(matched.body.items[0].signals));
  assert.ok(Array.isArray(matched.body.items[0].patternSeats));

  for (const [kind, query, expected] of [
    ['trade', 'plumb', 'Plumber'],
    ['offering', 'penetration', 'Penetration tester'],
    ['value', 'wis', 'Wisdom'],
  ]) {
    const suggested = await invoke(
      accountHandler,
      'GET',
      `/api/account/sponsorship/suggestions/?kind=${kind}&q=${query}`,
      { params: { slug: ['sponsorship', 'suggestions'] }, headers: { cookie: auth.cookie } }
    );
    assert.strictEqual(suggested.status, 200, JSON.stringify(suggested.body));
    assert.ok(suggested.body.items.some((item) => item.label === expected));
    assert.ok(suggested.body.items.every((item) => Array.isArray(item.temples)));
  }
  const invalidSuggestion = await invoke(
    accountHandler,
    'GET',
    '/api/account/sponsorship/suggestions/?kind=unknown&q=test',
    { params: { slug: ['sponsorship', 'suggestions'] }, headers: { cookie: auth.cookie } }
  );
  assert.strictEqual(invalidSuggestion.status, 400);

  const expanded = await invoke(
    accountHandler,
    'GET',
    '/api/account/sponsorship/matches/?businessName=Athena%20Design&relatedTo=athena&values=wisdom',
    { params: { slug: ['sponsorship', 'matches'] }, headers: { cookie: auth.cookie } }
  );
  assert.strictEqual(expanded.status, 200, JSON.stringify(expanded.body));
  assert.strictEqual(expanded.body.relatedTo, 'athena');
  assert.strictEqual(expanded.body.items[0].templeId, 'athena');
  assert.strictEqual(expanded.body.items[0].relatedTo, 'athena');

  const slots = (await getSlots('nike')).filter(
    (slot) => slot.status === 'available' && !slot.is_bundle
  );
  assert.ok(slots.length > 0);
  const slot = slots[0];
  const created = await invoke(accountHandler, 'POST', '/api/account/sponsorship/requests/', {
    params: { slug: ['sponsorship', 'requests'] },
    headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf },
    body: {
      businessName: 'Victory Studio',
      websiteUrl: 'https://example.com',
      industry: 'Design',
      keywords: ['victory'],
      pricingPreference: 'complimentary',
      items: [
        {
          templeId: 'nike',
          slotId: slot.id,
          matchScore: 1,
          rationale: [{ lead: 'Forged client explanation', why: 'This must never reach review.' }],
        },
      ],
    },
  });
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const request = created.body.request;
  const item = request.items[0];
  assert.notStrictEqual(item.matchScore, 1, 'server recomputes the client-supplied score');
  assert.ok(item.rationale.length > 0, 'server attaches canonical evidence');
  assert.ok(!JSON.stringify(item.rationale).includes('Forged client explanation'));

  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#d4af37' } })
    .png()
    .toBuffer();
  const uploaded = await invoke(
    accountHandler,
    'POST',
    `/api/account/sponsorship/requests/${request.id}/items/${item.id}/creative/`,
    {
      params: { slug: ['sponsorship', 'requests', request.id, 'items', item.id, 'creative'] },
      headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf },
      body: { image: `data:image/png;base64,${png.toString('base64')}`, filename: 'victory.png' },
    }
  );
  assert.strictEqual(uploaded.status, 200, JSON.stringify(uploaded.body));

  const boot = await invoke(adminLogin, 'POST', '/api/admin/portal/login/', {
    body: { email: 'admin@punicodex.com', password: process.env.ADMIN_PASSWORD },
    headers: { 'x-forwarded-for': '10.91.0.1' },
  });
  assert.strictEqual(boot.status, 200, JSON.stringify(boot.body));
  const admin = adminHeader(boot.body.token);

  await assert.rejects(
    () => studio.adminSetTerms(request.id, { model: 'quoted', monthlyPriceCents: 5000 }, null),
    (err) => err.code === 'traffic_threshold_not_met'
  );

  const terms = await invoke(
    termsHandler,
    'PUT',
    `/api/admin/portal/sponsorship-requests/${request.id}/terms/`,
    {
      params: { id: request.id },
      headers: admin,
      body: { model: 'complimentary', termMonths: 12, note: 'Founding placement; no billing.' },
    }
  );
  assert.strictEqual(terms.status, 200, JSON.stringify(terms.body));
  assert.strictEqual(terms.body.terms.model, 'complimentary');

  const reviewed = await invoke(
    reviewHandler,
    'POST',
    `/api/admin/portal/sponsorship-requests/${request.id}/review/`,
    {
      params: { id: request.id },
      headers: admin,
      body: { action: 'approve' },
    }
  );
  assert.strictEqual(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.strictEqual(reviewed.body.results[0].status, 'approved');
  const booking = await getBookingById(reviewed.body.results[0].bookingId);
  assert.strictEqual(booking.status, 'pending_approval');
  assert.strictEqual(booking.pricing_model, 'complimentary');
  assert.strictEqual(Number(booking.quoted_amount_cents), 0);
  assert.ok(booking.creative_path);
  assert.strictEqual(booking.stripe_session_id, null);

  await require('../platform/db/operational').run(
    "UPDATE sponsorship_request_items SET status = 'pending' WHERE id = $1",
    [item.id]
  );
  const retried = await studio.adminReviewRequest(request.id, { action: 'approve' }, null);
  assert.strictEqual(retried.results[0].bookingId, booking.id);
  assert.strictEqual(retried.results[0].status, 'approved');

  const own = await invoke(accountHandler, 'GET', '/api/account/sponsorship/requests/', {
    params: { slug: ['sponsorship', 'requests'] },
    headers: { cookie: auth.cookie },
  });
  assert.strictEqual(own.status, 200);
  assert.strictEqual(own.body.items[0].items[0].bookingId, booking.id);

  const operational = require('../platform/db/operational');
  const day = new Date().toISOString().slice(0, 10);
  await operational.run(
    `INSERT INTO site_analytics_daily (day, temple_id, human_views)
     VALUES ($1, 'nike', 20000)
     ON CONFLICT(day, temple_id) DO UPDATE SET human_views = 20000`,
    [day]
  );
  const account = await identity.getAccountByEmail('studio@example.com');
  const quoted = await studio.createRequest(account, {
    businessName: 'Victory Studio',
    pricingPreference: 'price_on_request',
    items: [{ templeId: 'nike', slotId: slots[1].id }],
  });
  const quotedPng = await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#1a2b4c' },
  })
    .png()
    .toBuffer();
  await studio.uploadItemCreative(account, quoted.request.id, quoted.request.items[0].id, {
    image: `data:image/png;base64,${quotedPng.toString('base64')}`,
    filename: 'quoted.png',
  });
  await studio.adminSetTerms(
    quoted.request.id,
    { model: 'quoted', monthlyPriceCents: 5000, setupFeeCents: 10000, termMonths: 12 },
    null
  );
  const paid = await studio.adminReviewRequest(quoted.request.id, { action: 'approve' }, null);
  assert.strictEqual(paid.results[0].status, 'awaiting_payment');
  assert.strictEqual(paid.results[0].stripeUrl, 'https://checkout.stripe.test/studio');
  const paidBooking = await getBookingById(paid.results[0].bookingId);
  assert.strictEqual(paidBooking.status, 'pending_payment');
  assert.strictEqual(Number(paidBooking.quoted_amount_cents), 70000);
  assert.strictEqual(paidBooking.stripe_session_id, 'cs_test_studio');
  const createsBeforeReuse = stripeCreateCount;
  const reused = await invoke(
    accountHandler,
    'POST',
    `/api/account/sponsorship/requests/${quoted.request.id}/checkout/`,
    {
      params: { slug: ['sponsorship', 'requests', quoted.request.id, 'checkout'] },
      headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf },
      body: {},
    }
  );
  assert.strictEqual(reused.status, 200, JSON.stringify(reused.body));
  assert.strictEqual(reused.body.stripeUrl, 'https://checkout.stripe.test/studio');
  assert.strictEqual(stripeCreateCount, createsBeforeReuse);

  stripeSessionState.status = 'expired';
  const renewed = await studio.createCheckoutForRequest(account.id, quoted.request.id);
  assert.strictEqual(renewed.stripeUrl, 'https://checkout.stripe.test/studio');
  assert.strictEqual(stripeCreateCount, createsBeforeReuse + 1);
  stripeSessionState.status = 'open';
  await markBookingPaid('cs_test_studio', 'pi_test_studio', 70000);
  const afterPayment = await studio.listOwnRequests(account.id);
  assert.strictEqual(afterPayment.find((item) => item.id === quoted.request.id).status, 'approved');
  const paidBookingAfter = await getBookingById(paid.results[0].bookingId);
  assert.strictEqual(paidBookingAfter.status, 'pending_approval');
  assert.strictEqual(paidBookingAfter.creative_original_name, 'quoted.png');

  await assert.rejects(
    () =>
      studio.uploadItemCreative(
        { id: 'another-account', email: 'other@example.com' },
        request.id,
        item.id,
        {}
      ),
    (err) => err.code === 'request_not_found'
  );
  console.log(
    '  ✓ sponsor matching, login, uploads, traffic-gated complimentary and quoted approvals, retries, and ownership passed'
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
