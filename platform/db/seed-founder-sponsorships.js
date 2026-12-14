#!/usr/bin/env node
/**
 * Seed the founder's own live projects into resonant flagship temple frames
 * as complimentary founding placements.
 *
 * Runs through platform/db/operational.js so it seeds local SQLite (including
 * CI's db-init golden DB) and production Postgres alike. Idempotent: re-runs
 * reconcile missing links and never duplicate or overwrite a third-party
 * sponsor's claim on a slot.
 *
 * Usage:
 *   node platform/db/seed-founder-sponsorships.js
 *   DATABASE_URL=... node platform/db/seed-founder-sponsorships.js
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ARCHETYPES } = require('../../js/archetypes-v2.js');
const FLAGSHIP_DATA = require('../../scripts/flagship-data.json');
const operational = require('./operational');
const { FOUNDER_EMAIL, FOUNDER_PLACEMENTS } = require('./founder-sponsorships');
const studio = require('../api/sponsorship-studio');
const identity = require('../api/identity');
const tenantPortal = require('../api/tenant-portal');
const { validateMeta, validateCompanyName } = require('../api/booking-validation');

const ROOT = path.join(__dirname, '..', '..');
const ACTIVE_STATUSES = [
  'pending_payment',
  'pending_application',
  'pending_upload',
  'pending_approval',
  'approved',
  'live',
];

const SLOT_TYPES = [
  'Banner',
  'Box',
  'Box',
  'Banner',
  'Box',
  'Box',
  'Banner',
  'Box',
  'Box',
  'Banner',
  'Box',
  'Box',
  'Banner',
];

// Mirrors SLOT_PRICES_CENTS / FULLPAGE_PRICES_CENTS in scripts/create-flagship.js.
// Kept metadata-only so @vercel/nft never globs sites/**/index.html into Lambdas.
const SLOT_PRICES_CENTS = {
  SSS: [75000, 30000, 26000, 47000, 20000, 15000, 27000, 11000, 9000, 16000, 7000, 6000, 11000],
  S: [37500, 15000, 13000, 23500, 10000, 7500, 13500, 5500, 4500, 8000, 3500, 3000, 5500],
  A: [22500, 9000, 7800, 14100, 6000, 4500, 8100, 3300, 2700, 4800, 2100, 1800, 3300],
  B: [15000, 6000, 5200, 9400, 4000, 3000, 5400, 2200, 1800, 3200, 1400, 1200, 2200],
  C: [7500, 3000, 2600, 4700, 2000, 1500, 2700, 1100, 900, 1600, 700, 600, 1100],
};
const FULLPAGE_PRICES_CENTS = { SSS: 250000, S: 125000, A: 75000, B: 50000, C: 25000 };

function creativePublicPath(entry) {
  return `/assets/founder-sponsorships/${entry.key}.webp`;
}

function addMonthsIso(date, months) {
  const next = new Date(date);
  next.setUTCMonth(next.getUTCMonth() + months);
  return next.toISOString();
}

function slugify(text) {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function buildTempleSlotDefinitions(templeId) {
  const archetype = ARCHETYPES.find((entry) => entry.id === templeId && entry.built !== false);
  if (!archetype) return null;
  const tier = archetype.rentalTier || 'B';
  const prices = SLOT_PRICES_CENTS[tier] || SLOT_PRICES_CENTS.B;
  const fullpagePrice = FULLPAGE_PRICES_CENTS[tier] || FULLPAGE_PRICES_CENTS.B;
  const names = FLAGSHIP_DATA.slotNames?.[templeId];
  if (names && names.length !== SLOT_TYPES.length) {
    throw new Error(`Slot-name registry for ${templeId} has ${names.length} entries, expected 13`);
  }

  const slots = SLOT_TYPES.map((type, index) => {
    const name = names?.[index] || `${archetype.unicode || templeId} ${type} ${index + 1}`;
    const isBanner = type === 'Banner';
    return {
      sortOrder: index + 1,
      name,
      slug: `${templeId}-${slugify(name)}`,
      width: isBanner ? 1200 : 600,
      height: isBanner ? 400 : 600,
      aspectRatio: isBanner ? '1200:400' : '600:600',
      priceCents: prices[index],
      isBundle: 0,
    };
  });
  slots.push({
    sortOrder: 14,
    name: 'Full Page Takeover',
    slug: `${templeId}-full-page-takeover`,
    width: 1200,
    height: 400,
    aspectRatio: null,
    priceCents: fullpagePrice,
    isBundle: 1,
  });
  return slots;
}

async function ensureTempleSlots(h, templeId) {
  const existing = await h.get('SELECT COUNT(*) AS c FROM ad_slots WHERE site_slug = $1', [
    templeId,
  ]);
  if (Number(existing?.c || 0) >= 14) return;

  const parsed = buildTempleSlotDefinitions(templeId);
  if (!parsed) return;

  const maxRow = await h.get('SELECT COALESCE(MAX(id), 0) AS max_id FROM ad_slots', []);
  let nextId = Number(maxRow?.max_id || 0);
  const bundle = parsed.find((s) => s.isBundle);
  for (const slot of parsed) {
    const present = await h.get(
      'SELECT id FROM ad_slots WHERE site_slug = $1 AND sort_order = $2',
      [templeId, slot.sortOrder]
    );
    if (present) continue;
    nextId += 1;
    await h.run(
      `INSERT INTO ad_slots (id, name, slug, width, height, price_cents, aspect_ratio, sort_order, is_bundle, site_slug)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        nextId,
        slot.name,
        slot.slug,
        slot.width,
        slot.height,
        slot.priceCents,
        slot.aspectRatio,
        slot.sortOrder,
        slot.isBundle,
        templeId,
      ]
    );
  }
  if (bundle) {
    const bundleRow = await h.get(
      'SELECT id FROM ad_slots WHERE site_slug = $1 AND is_bundle = 1',
      [templeId]
    );
    const members = await h.all(
      'SELECT id FROM ad_slots WHERE site_slug = $1 AND is_bundle = 0 ORDER BY sort_order',
      [templeId]
    );
    for (const member of members) {
      await h.run(
        'INSERT INTO bundle_members (bundle_slot_id, member_slot_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [bundleRow.id, member.id]
      );
    }
  }
}

async function findExistingSeedItem(h, requestId, templeId) {
  return h.get('SELECT * FROM sponsorship_request_items WHERE request_id = $1 AND temple_id = $2', [
    requestId,
    templeId,
  ]);
}

async function ensureSeedRequest(h, accountId, entry, creativePath, nowIso) {
  const publicId = `SR-FOUNDER-${entry.key.toUpperCase()}`;
  let request = await h.get('SELECT * FROM sponsorship_requests WHERE public_id = $1', [publicId]);
  if (!request) {
    const id = crypto.randomUUID();
    await h.run(
      `INSERT INTO sponsorship_requests (
         id, public_id, account_id, business_name, website_url, industry, brief, keywords,
         pricing_preference, status, commercial_model, term_months, terms_note,
         reviewer_note, reviewed_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'complimentary', 'approved', 'complimentary', 12, $9, $10, $11, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [
        id,
        publicId,
        accountId,
        entry.businessName,
        entry.websiteUrl,
        entry.industry,
        `Founding placement for ${entry.businessName} on the ${entry.templeId} temple.`,
        JSON.stringify([entry.industry]),
        'Founder-owned project · complimentary founding placement',
        'Approved as a founding placement.',
        nowIso,
      ]
    );
    request = await h.get('SELECT * FROM sponsorship_requests WHERE id = $1', [id]);
  }

  let item = await findExistingSeedItem(h, request.id, entry.templeId);
  if (!item) {
    const id = crypto.randomUUID();
    await h.run(
      `INSERT INTO sponsorship_request_items (
         id, request_id, temple_id, slot_id, match_score, rationale,
         custom_heading, custom_subtitle, creative_path, creative_original_name,
         status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'approved', $11, CURRENT_TIMESTAMP)`,
      [
        id,
        request.id,
        entry.templeId,
        entry.slotId,
        entry.matchScore,
        JSON.stringify(entry.rationale),
        entry.customHeading,
        entry.customSubtitle,
        creativePath,
        `${entry.key}.webp`,
        nowIso,
      ]
    );
    item = await h.get('SELECT * FROM sponsorship_request_items WHERE id = $1', [id]);
  }
  return { request, item };
}

async function releaseSupersededPlacements(h, placements) {
  for (const entry of placements) {
    const marker = `[founder-seed:${entry.key}]`;
    const publicId = `SR-FOUNDER-${entry.key.toUpperCase()}`;
    const request = await h.get('SELECT id FROM sponsorship_requests WHERE public_id = $1', [
      publicId,
    ]);
    if (!request) continue;
    const target = await h.get('SELECT id FROM ad_slots WHERE site_slug = $1 AND sort_order = $2', [
      entry.templeId,
      entry.sortOrder,
    ]);
    const items = await h.all('SELECT * FROM sponsorship_request_items WHERE request_id = $1', [
      request.id,
    ]);
    for (const item of items) {
      if (target && Number(item.slot_id) === Number(target.id)) continue;
      if (!item.booking_id) continue;
      const booking = await h.get('SELECT * FROM bookings WHERE id = $1', [item.booking_id]);
      if (!booking || !String(booking.admin_note || '').includes(marker)) continue;
      if (ACTIVE_STATUSES.includes(booking.status)) {
        await h.run(
          `UPDATE bookings SET status = 'ended', admin_note = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [`${booking.admin_note} · moved to ${entry.templeId}`, booking.id]
        );
        await h.run(
          `UPDATE ad_slots SET status = 'available', current_booking_id = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE current_booking_id = $1`,
          [booking.id]
        );
      }
      await h.run(
        `UPDATE sponsorship_request_items SET slot_id = COALESCE($1, slot_id), temple_id = $2,
           booking_id = NULL, match_score = $3, rationale = $4, custom_heading = $5,
           custom_subtitle = $6, creative_path = $7, updated_at = CURRENT_TIMESTAMP WHERE id = $8`,
        [
          target?.id || null,
          entry.templeId,
          entry.matchScore,
          JSON.stringify(entry.rationale),
          entry.customHeading,
          entry.customSubtitle,
          entry.creativePath,
          item.id,
        ]
      );
    }
  }
}

async function seedFounderSponsorships({ email = FOUNDER_EMAIL, actor = null } = {}) {
  await studio.ensureSchema();

  const placements = [];
  for (const entry of FOUNDER_PLACEMENTS) {
    const creativePath = creativePublicPath(entry);
    const diskPath = path.join(ROOT, 'assets', 'founder-sponsorships', `${entry.key}.webp`);
    if (!fs.existsSync(diskPath)) {
      throw new Error(
        `Missing creative ${creativePath} — run node scripts/bake-founder-creatives.js`
      );
    }
    const nameError = validateCompanyName(entry.businessName);
    if (nameError) throw new Error(`${entry.key}: ${nameError}`);
    placements.push({ ...entry, slotId: null, creativePath });
  }

  await tenantPortal.ensureSchema();
  const account = await identity.provisionIdentity({
    email,
    displayName: 'Martin Khoury',
    status: 'active',
    verified: true,
  });
  const { account: tenant } = await tenantPortal.provisionTenantAccount(account.email, {
    kind: 'sponsor',
  });
  await identity.linkIdentity(account.id, 'tenant', tenant.id);

  await operational.transaction(async (h) => {
    await releaseSupersededPlacements(h, placements);
  });

  const now = new Date();
  const nowIso = now.toISOString();
  const endsIso = addMonthsIso(now, 12);
  const results = [];

  for (const entry of placements) {
    const outcome = await operational.transaction(async (h) => {
      await ensureTempleSlots(h, entry.templeId);
      const slot = await h.get('SELECT * FROM ad_slots WHERE site_slug = $1 AND sort_order = $2', [
        entry.templeId,
        entry.sortOrder,
      ]);
      if (!slot) {
        return { key: entry.key, templeId: entry.templeId, status: 'skipped_no_slot' };
      }
      const metaError = validateMeta(slot.width, entry.customHeading, entry.customSubtitle);
      if (metaError) throw new Error(`${entry.key}: ${metaError}`);

      const active = await h.get(
        `SELECT id, email, admin_note FROM bookings
          WHERE slot_id = $1 AND status IN (${ACTIVE_STATUSES.map((_, i) => `$${i + 2}`).join(', ')})
          ORDER BY id DESC LIMIT 1`,
        [slot.id, ...ACTIVE_STATUSES]
      );
      const marker = `[founder-seed:${entry.key}]`;
      if (active && !String(active.admin_note || '').includes(marker)) {
        return {
          key: entry.key,
          templeId: entry.templeId,
          slotId: Number(slot.id),
          status: 'skipped_claimed',
          bookingId: Number(active.id),
        };
      }

      const { request, item } = await ensureSeedRequest(
        h,
        account.id,
        { ...entry, slotId: slot.id },
        entry.creativePath,
        nowIso
      );

      let bookingId = item.booking_id ? Number(item.booking_id) : active?.id;
      if (bookingId) {
        const existing = await h.get('SELECT id FROM bookings WHERE id = $1', [bookingId]);
        if (!existing) bookingId = null;
      }

      if (!bookingId) {
        bookingId = await h.insert(
          `INSERT INTO bookings (
             slot_id, email, company_name, website_url, custom_heading, custom_subtitle,
             status, amount_paid_cents, creative_path, creative_original_name, admin_note,
             analytics_token, public_id, started_at, ends_at, created_at, updated_at,
             lease_months, site_slug, trial_months, trial_ends_at, billing_starts_at,
             billing_status, sponsorship_request_item_id, pricing_model, quoted_amount_cents,
             commercial_terms
           ) VALUES ($1, $2, $3, $4, $5, $6, 'live', 0, $7, $8, $9, $10, $11, $12, $13, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP,
             12, $14, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'complimentary', $15, 'complimentary', 0, $16)
           RETURNING id`,
          [
            slot.id,
            account.email,
            entry.businessName,
            entry.websiteUrl,
            entry.customHeading,
            entry.customSubtitle,
            entry.creativePath,
            `${entry.key}.webp`,
            `${marker} Complimentary founding placement`,
            crypto.randomBytes(24).toString('hex'),
            crypto.randomBytes(24).toString('hex'),
            nowIso,
            endsIso,
            entry.templeId,
            item.id,
            'Founder-owned project · 12-month complimentary founding term',
          ]
        );
      } else {
        await h.run(
          `UPDATE bookings SET status = 'live', creative_path = $1, custom_heading = $2,
             custom_subtitle = $3, website_url = $4, pricing_model = 'complimentary',
             quoted_amount_cents = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $5`,
          [
            entry.creativePath,
            entry.customHeading,
            entry.customSubtitle,
            entry.websiteUrl,
            bookingId,
          ]
        );
      }

      await h.run(
        `UPDATE sponsorship_request_items SET slot_id = $1, booking_id = $2, status = 'approved',
           creative_path = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4`,
        [slot.id, bookingId, entry.creativePath, item.id]
      );
      await h.run(
        `UPDATE ad_slots SET status = 'live', current_booking_id = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 OR id IN (SELECT member_slot_id FROM bundle_members WHERE bundle_slot_id = $3)`,
        [bookingId, slot.id, slot.id]
      );

      return {
        key: entry.key,
        templeId: entry.templeId,
        slotId: Number(slot.id),
        bookingId: Number(bookingId),
        requestId: request.public_id,
        status: active ? 'reconciled' : 'seeded',
      };
    });
    results.push(outcome);
  }

  if (actor || results.some((r) => r.status === 'seeded')) {
    await require('../api/admin-actions').logAction({
      adminUserId: actor?.user?.id || null,
      action: 'portal.sponsorship-requests.seed-founder',
      target: `account:${account.id}`,
      meta: {
        email: account.email,
        seeded: results.filter((r) => r.status === 'seeded').length,
        results,
      },
    });
  }

  return {
    email: account.email,
    accountId: account.id,
    results,
    seeded: results.filter((r) => r.status === 'seeded').length,
    reconciled: results.filter((r) => r.status === 'reconciled').length,
    skipped: results.filter((r) => r.status.startsWith('skipped')).length,
  };
}

if (require.main === module) {
  seedFounderSponsorships()
    .then(async (result) => {
      for (const row of result.results) {
        console.log(
          `  ${row.status.padEnd(16)} ${row.key.padEnd(16)} → ${row.templeId} (slot ${row.slotId || '—'})`
        );
      }
      console.log(
        `Founder sponsorships: ${result.seeded} seeded, ${result.reconciled} reconciled, ${result.skipped} skipped (${result.email})`
      );
      await operational.closeDb();
    })
    .catch(async (err) => {
      console.error(`Founder sponsorship seed failed: ${err.message}`);
      await operational.closeDb();
      process.exit(1);
    });
}

module.exports = { seedFounderSponsorships, ensureTempleSlots, buildTempleSlotDefinitions };
