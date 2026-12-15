const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

process.env.ADMIN_PASSWORD = 'founder-seed-test-admin';
process.env.PUNICODEX_BCRYPT_ROUNDS = '4';

const { prepareTestDb } = require('./helpers/test-db');
prepareTestDb(__filename);

const { invoke, adminHeader } = require('./helpers/http');
const operational = require('../platform/db/operational');
const { FOUNDER_PLACEMENTS } = require('../platform/db/founder-sponsorships');
const {
  seedFounderSponsorships,
  ensureTempleSlots,
  buildTempleSlotDefinitions,
} = require('../platform/db/seed-founder-sponsorships');
const seedHandler = require('../platform/api-handlers/admin/portal/sponsorship-requests/seed-founder/index.js');
const adminLogin = require('../platform/api-handlers/admin/portal/login/index.js');
const studio = require('../platform/api/sponsorship-studio');
const identity = require('../platform/api/identity');
const { getSlots } = require('../platform/api/bookings');

async function run() {
  const { FOUNDER_EMAIL: email } = require('../platform/db/founder-sponsorships');
  for (const entry of FOUNDER_PLACEMENTS) {
    const file = path.join(__dirname, '..', 'assets', 'founder-sponsorships', `${entry.key}.webp`);
    assert.ok(fs.existsSync(file), `creative exists for ${entry.key}`);
    const meta = await sharp(file).metadata();
    assert.strictEqual(meta.format, 'webp');
    assert.ok(meta.width >= 600 && meta.height >= 400, `${entry.key} has real dimensions`);
  }

  const seedSource = fs.readFileSync(
    path.join(__dirname, '..', 'platform', 'db', 'seed-founder-sponsorships.js'),
    'utf8'
  );
  assert.ok(
    !/path\.(?:join|resolve)\([^)]*['"]sites['"]\s*,/.test(seedSource),
    'seed-founder-sponsorships must never glob sites/<variable>/... into serverless bundles'
  );

  for (const entry of FOUNDER_PLACEMENTS) {
    const defs = buildTempleSlotDefinitions(entry.templeId);
    assert.strictEqual(defs.length, 14, `${entry.templeId} has 14 canonical slots`);
    assert.ok(entry.sortOrder > 1, `${entry.key} leaves the Crown Banner available`);
    const founderFrame = defs.find((slot) => slot.sortOrder === entry.sortOrder);
    if (entry.creative.layout === 'banner') {
      assert.strictEqual(founderFrame.width, 1200, `${entry.key} banner uses a banner frame`);
      assert.strictEqual(founderFrame.height, 400);
    } else {
      assert.strictEqual(founderFrame.width, 600, `${entry.key} box uses a box frame`);
      assert.strictEqual(founderFrame.height, 600);
    }
    const html = fs.readFileSync(
      path.join(__dirname, '..', 'sites', entry.templeId, 'index.html'),
      'utf8'
    );
    const expected = [
      ...html.matchAll(/<div class="space-slot[^"]*" data-space="(\d+)" data-price-cents="(\d+)"/g),
    ].map((match) => ({ sortOrder: Number(match[1]), priceCents: Number(match[2]) }));
    assert.strictEqual(expected.length, 14, `${entry.templeId} HTML exposes 14 slots`);
    for (const slot of defs) {
      const fromHtml = expected.find((row) => row.sortOrder === slot.sortOrder);
      assert.strictEqual(
        slot.priceCents,
        fromHtml.priceCents,
        `${entry.templeId} slot ${slot.sortOrder} price`
      );
    }

    const existingRows = await operational.all(
      'SELECT sort_order, name, width, height, price_cents, is_bundle FROM ad_slots WHERE site_slug = $1 ORDER BY sort_order',
      [entry.templeId]
    );
    assert.deepStrictEqual(
      existingRows.map((row) => [
        row.sort_order,
        row.width,
        row.height,
        row.price_cents,
        row.is_bundle,
      ]),
      defs.map((row) => [row.sortOrder, row.width, row.height, row.priceCents, row.isBundle]),
      `${entry.templeId} metadata matches seeded DB slots`
    );
    const bespokeNames = require('../scripts/flagship-data.json').slotNames?.[entry.templeId];
    if (bespokeNames) {
      assert.deepStrictEqual(
        defs.slice(0, 13).map((row) => row.name),
        bespokeNames,
        `${entry.templeId} uses canonical bespoke slot names`
      );
    }
  }

  await operational.transaction(async (h) => {
    await ensureTempleSlots(h, 'haniyasubime');
  });
  const freshSlots = await operational.all(
    'SELECT sort_order FROM ad_slots WHERE site_slug = $1 ORDER BY sort_order',
    ['haniyasubime']
  );
  assert.strictEqual(freshSlots.length, 14, 'ensureTempleSlots seeds an unseeded flagship');
  const memberCount = await operational.get(
    "SELECT COUNT(*) AS c FROM bundle_members WHERE bundle_slot_id IN (SELECT id FROM ad_slots WHERE site_slug = 'haniyasubime' AND is_bundle = 1)"
  );
  assert.strictEqual(Number(memberCount.c), 13, 'fresh bundle has 13 member slots');

  const first = await seedFounderSponsorships({ email });
  assert.strictEqual(first.seeded + first.reconciled, FOUNDER_PLACEMENTS.length);
  assert.strictEqual(first.skipped, 0);

  const account = await identity.getAccountByEmail(email);
  assert.ok(account, 'founder account provisioned');
  assert.strictEqual(account.status, 'active');

  const requests = await studio.listOwnRequests(account.id);
  assert.strictEqual(requests.length, FOUNDER_PLACEMENTS.length);
  for (const request of requests) {
    assert.strictEqual(request.status, 'approved');
    assert.strictEqual(request.terms.model, 'complimentary');
    assert.strictEqual(request.items.length, 1);
    assert.strictEqual(request.items[0].status, 'approved');
  }

  for (const entry of FOUNDER_PLACEMENTS) {
    const slots = await getSlots(entry.templeId);
    const crown = slots.find((s) => s.sort_order === 1);
    assert.strictEqual(crown.status, 'available', `${entry.templeId} Crown Banner stays open`);
    const slot = slots.find((s) => s.sort_order === entry.sortOrder);
    assert.strictEqual(slot.status, 'live', `${entry.templeId} slot is live`);
    assert.strictEqual(slot.company_name, entry.businessName);
    assert.strictEqual(slot.creative_path, `/assets/founder-sponsorships/${entry.key}.webp`);
    assert.ok(slot.public_id && slot.public_id.length >= 32, 'public tracking id exposed');
    assert.ok(!slot.analytics_token, 'secret analytics token never exposed on public slot payload');
  }

  const bookingCount = await operational.get('SELECT COUNT(*) AS c FROM bookings');
  const second = await seedFounderSponsorships({ email });
  assert.strictEqual(second.seeded, 0);
  assert.strictEqual(second.reconciled, FOUNDER_PLACEMENTS.length);
  const bookingCountAfter = await operational.get('SELECT COUNT(*) AS c FROM bookings');
  assert.strictEqual(Number(bookingCountAfter.c), Number(bookingCount.c), 'idempotent re-run');

  const openEntry = FOUNDER_PLACEMENTS[0];
  await operational.run(
    `UPDATE bookings SET status = 'cancelled' WHERE id IN (
       SELECT current_booking_id FROM ad_slots WHERE site_slug = $1 AND sort_order = $2
     )`,
    [openEntry.templeId, openEntry.sortOrder]
  );
  await operational.run(
    'UPDATE ad_slots SET status = $1, current_booking_id = NULL WHERE site_slug = $2 AND sort_order = $3',
    ['available', openEntry.templeId, openEntry.sortOrder]
  );
  await operational.run(
    'INSERT INTO bookings (slot_id, email, company_name, status, analytics_token, public_id, site_slug) VALUES ((SELECT id FROM ad_slots WHERE site_slug = $1 AND sort_order = $2), $3, $4, $5, $6, $7, $8)',
    [
      openEntry.templeId,
      openEntry.sortOrder,
      'customer@example.com',
      'Real Customer Co',
      'approved',
      'a'.repeat(48),
      'b'.repeat(48),
      openEntry.templeId,
    ]
  );

  const third = await seedFounderSponsorships({ email });
  const skippedRow = third.results.find((r) => r.key === openEntry.key);
  assert.strictEqual(skippedRow.status, 'skipped_claimed', 'never clobbers a third-party claim');
  const untouched = await operational.get(
    `SELECT b.status, b.company_name FROM ad_slots s JOIN bookings b ON b.slot_id = s.id
      WHERE s.site_slug = $1 AND s.sort_order = $2 AND b.email = $3`,
    [openEntry.templeId, openEntry.sortOrder, 'customer@example.com']
  );
  assert.strictEqual(untouched?.status, 'approved', 'customer booking remains approved');
  const founderClaims = await operational.get(
    `SELECT COUNT(*) AS c FROM bookings b JOIN ad_slots s ON s.id = b.slot_id
      WHERE s.site_slug = $1 AND s.sort_order = $2 AND b.email = $3 AND b.status != 'cancelled'`,
    [openEntry.templeId, openEntry.sortOrder, email]
  );
  assert.strictEqual(Number(founderClaims.c), 0, 'no founder booking created on a claimed slot');

  const mover = FOUNDER_PLACEMENTS.find((entry) => entry.key === 'ghoulverse');
  const originalTemple = mover.templeId;
  try {
    mover.templeId = 'hades';
    const moved = await seedFounderSponsorships({ email });
    assert.strictEqual(moved.results.find((r) => r.key === 'ghoulverse').status, 'seeded');
    const freed = await operational.get(
      'SELECT status, current_booking_id FROM ad_slots WHERE site_slug = $1 AND sort_order = $2',
      [originalTemple, mover.sortOrder]
    );
    assert.strictEqual(freed.status, 'available', 'moving a placement frees the old slot');
    assert.strictEqual(freed.current_booking_id, null);
    const claimed = await operational.get(
      `SELECT b.company_name FROM ad_slots s JOIN bookings b ON b.id = s.current_booking_id
        WHERE s.site_slug = $1 AND s.sort_order = $2 AND s.status = 'live'`,
      ['hades', mover.sortOrder]
    );
    assert.strictEqual(claimed?.company_name, 'GhoulVerse', 'new temple serves the moved frame');
  } finally {
    mover.templeId = originalTemple;
    await seedFounderSponsorships({ email });
  }

  const unauth = await invoke(
    seedHandler,
    'POST',
    '/api/admin/portal/sponsorship-requests/seed-founder/'
  );
  assert.strictEqual(unauth.status, 401, 'admin seed endpoint requires portal auth');

  const boot = await invoke(adminLogin, 'POST', '/api/admin/portal/login/', {
    body: { email: 'admin@punicodex.com', password: process.env.ADMIN_PASSWORD },
    headers: { 'x-forwarded-for': '10.92.0.1' },
  });
  assert.strictEqual(boot.status, 200, JSON.stringify(boot.body));
  const viaAdmin = await invoke(
    seedHandler,
    'POST',
    '/api/admin/portal/sponsorship-requests/seed-founder/',
    {
      headers: adminHeader(boot.body.token),
    }
  );
  assert.strictEqual(viaAdmin.status, 200, JSON.stringify(viaAdmin.body));
  assert.strictEqual(viaAdmin.body.ok, true);
  assert.ok(Array.isArray(viaAdmin.body.results));

  await operational.closeDb();
  console.log(
    '  ✓ founder placements seed, render, reconcile idempotently, and protect third-party claims'
  );
}

run().catch(async (err) => {
  console.error(err);
  await operational.closeDb();
  process.exit(1);
});
