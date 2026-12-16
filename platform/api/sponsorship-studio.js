const crypto = require('node:crypto');
const operational = require('../db/operational');
const migration = require('../db/migrate-sponsorship-studio');
const intelligence = require('./sponsorship-intelligence');
const { ARCHETYPES } = require('../../js/archetypes-v2.js');
const { LEXICON } = require('../../type/js/lexicon.js');

const DEFAULT_TRAFFIC_THRESHOLD =
  Number(process.env.PUNICODEX_SPONSORSHIP_TRAFFIC_THRESHOLD) || 10000;
const MAX_ITEMS = 12;
let schemaPromise = null;

function studioError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (operational.isPostgres()) await migration.migratePostgres();
      else migration.migrate(require('../db/connection').getDb());
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

function cleanText(value, max) {
  return String(value || '')
    .trim()
    .slice(0, max);
}

function cleanUrl(value) {
  const raw = cleanText(value, 500);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') throw new Error('protocol');
    return url.toString();
  } catch {
    throw studioError(400, 'Website must be a complete https:// URL', 'invalid_website');
  }
}

function parseKeywords(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(source.map((item) => cleanText(item, 60)).filter(Boolean))].slice(0, 16);
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function sanitizeItem(row) {
  return {
    id: row.id,
    requestId: row.request_id,
    templeId: row.temple_id,
    slotId: Number(row.slot_id),
    slotName: row.slot_name || null,
    slotSlug: row.slot_slug || null,
    width: Number(row.width || 0),
    height: Number(row.height || 0),
    isBundle: Boolean(row.is_bundle),
    matchScore: Number(row.match_score || 0),
    rationale: parseJson(row.rationale, []),
    customHeading: row.custom_heading || '',
    customSubtitle: row.custom_subtitle || '',
    creativePath: row.creative_path || null,
    originalName: row.creative_original_name || null,
    status: row.status,
    bookingId: row.booking_id ? Number(row.booking_id) : null,
    reviewerNote: row.reviewer_note || null,
  };
}

function sanitizeRequest(row, items = []) {
  return {
    id: row.id,
    publicId: row.public_id,
    businessName: row.business_name,
    websiteUrl: row.website_url || null,
    industry: row.industry || '',
    brief: row.brief || '',
    keywords: parseJson(row.keywords, []),
    pricingPreference: row.pricing_preference,
    status: row.status,
    terms: {
      model: row.commercial_model,
      monthlyPriceCents: row.monthly_price_cents,
      setupFeeCents: Number(row.setup_fee_cents || 0),
      termMonths: Number(row.term_months || 12),
      note: row.terms_note || '',
      trafficThreshold: row.traffic_threshold,
      trafficEvidence: parseJson(row.traffic_evidence, null),
    },
    reviewerNote: row.reviewer_note || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    items,
  };
}

async function itemsForRequests(requestIds) {
  if (!requestIds.length) return new Map();
  const placeholders = requestIds.map((_, index) => `$${index + 1}`).join(',');
  const rows = await operational.all(
    `SELECT i.*, s.name AS slot_name, s.slug AS slot_slug, s.width, s.height, s.is_bundle
       FROM sponsorship_request_items i
       JOIN ad_slots s ON s.id = i.slot_id
      WHERE i.request_id IN (${placeholders})
      ORDER BY i.match_score DESC, i.created_at ASC`,
    requestIds
  );
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.request_id)) grouped.set(row.request_id, []);
    grouped.get(row.request_id).push(sanitizeItem(row));
  }
  return grouped;
}

async function hydrateRequests(rows) {
  const grouped = await itemsForRequests(rows.map((row) => row.id));
  const reconciled = [];
  for (const item of grouped.values()) {
    for (const selection of item) {
      if (!selection.bookingId || selection.status !== 'awaiting_payment') continue;
      const booking = await operational.get('SELECT status FROM bookings WHERE id = $1', [
        selection.bookingId,
      ]);
      if (
        booking &&
        ['pending_upload', 'pending_approval', 'approved', 'live', 'trialing'].includes(
          booking.status
        )
      ) {
        if (booking.status === 'pending_upload' && selection.creativePath) {
          await require('./bookings').saveCreative(
            selection.bookingId,
            selection.creativePath,
            selection.originalName || 'creative'
          );
        }
        await operational.run(
          "UPDATE sponsorship_request_items SET status = 'approved', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
          [selection.id]
        );
        selection.status = 'approved';
        reconciled.push(selection);
      }
    }
  }
  const output = [];
  for (const row of rows) {
    if (reconciled.some((selection) => selection.requestId === row.id)) {
      row.status = await refreshRequestStatus(row.id);
    }
    output.push(sanitizeRequest(row, grouped.get(row.id) || []));
  }
  return output;
}

async function listOwnRequests(accountId) {
  await ensureSchema();
  const rows = await operational.all(
    'SELECT * FROM sponsorship_requests WHERE account_id = $1 ORDER BY created_at DESC LIMIT 100',
    [accountId]
  );
  return hydrateRequests(rows);
}

async function matchTemples(account, input = {}) {
  await ensureSchema();
  const businessName = cleanText(input.businessName || input.business, 120);
  const industry = cleanText(input.industry, 120);
  const domain = cleanText(input.domain || input.websiteUrl, 200);
  const brief = cleanText(input.brief, 1200);
  const keywords = parseKeywords(input.keywords);
  const offerings = parseKeywords(input.offerings);
  const values = parseKeywords(input.values);
  const relatedTo = cleanText(input.relatedTo, 64);
  if (
    !businessName &&
    !industry &&
    !brief &&
    !keywords.length &&
    !offerings.length &&
    !values.length &&
    !relatedTo
  ) {
    throw studioError(
      400,
      'Tell us your business, trade, or a few brand values',
      'match_input_required'
    );
  }
  const ranked = intelligence.rankTemples(
    { businessName, industry, domain, brief, keywords, offerings, values, relatedTo },
    2000
  );
  const selected = ranked.items
    .filter((match) => ARCHETYPES.some((item) => item.id === match.slug && item.built !== false))
    .slice(0, 48);
  const [slotRows, ownedRows] = await Promise.all([
    operational.all(
      `SELECT id, site_slug, name, slug, width, height, is_bundle, sort_order
         FROM ad_slots WHERE status = 'available' ORDER BY site_slug, sort_order`
    ),
    operational.all('SELECT DISTINCT site_slug FROM bookings WHERE LOWER(email) = $1', [
      String(account.email || '').toLowerCase(),
    ]),
  ]);
  const slotsByTemple = new Map();
  for (const slot of slotRows) {
    if (!slotsByTemple.has(slot.site_slug)) slotsByTemple.set(slot.site_slug, []);
    slotsByTemple.get(slot.site_slug).push({
      id: Number(slot.id),
      name: slot.name,
      slug: slot.slug,
      width: Number(slot.width),
      height: Number(slot.height),
      isBundle: Boolean(slot.is_bundle),
      sortOrder: Number(slot.sort_order),
    });
  }
  const owned = new Set(ownedRows.map((row) => row.site_slug));
  const entries = new Map(LEXICON.map((entry) => [entry.id, entry]));
  const archetypes = new Map(ARCHETYPES.map((item) => [item.id, item]));
  const items = selected.map((match) => {
    const entry = entries.get(match.slug) || {};
    const archetype = archetypes.get(match.slug) || {};
    const slots = slotsByTemple.get(match.slug) || [];
    const reasons = match.reasons.length ? match.reasons : match.composed ? [match.composed] : [];
    return {
      templeId: match.slug,
      name: entry.unicode || match.slug,
      pantheon: entry.pantheon || '',
      meaning: entry.meaning || '',
      tagline: archetype.tagline || '',
      domain: archetype.domainUnicode || null,
      score: match.score,
      fitScore: match.fitScore,
      matchLabel: match.matchLabel,
      strength: match.namesake
        ? 'namesake'
        : Object.keys(match.axes || {}).some((axis) => axis !== 'archetypal')
          ? 'direct'
          : 'archetypal',
      reasons: reasons.slice(0, 4).map((reason) => ({
        type: reason.type,
        lead: reason.lead,
        why: reason.why,
      })),
      signals: match.signals || [],
      matchedTerms: match.matchedTerms || [],
      patternSeats: match.patternSeats || [],
      sharedPatterns: match.sharedPatterns || [],
      relatedTo: match.relatedTo || null,
      slots,
      availableCount: slots.length,
      existingPatron: owned.has(match.slug),
      complimentary: true,
    };
  });
  return {
    items,
    profile: ranked.profile,
    engine: ranked.engine,
    relatedTo: relatedTo || null,
    policy: {
      model: 'complimentary',
      label: 'Complimentary founding placement',
      description:
        'No card and no automatic billing. A fee can be introduced only after an admin reviews real temple traffic and agrees written terms.',
    },
  };
}

function suggestTokens(input = {}) {
  const kind = cleanText(input.kind, 20) || 'trade';
  if (!['trade', 'offering', 'value'].includes(kind)) {
    throw studioError(400, 'Suggestion kind must be trade, offering, or value', 'invalid_kind');
  }
  const query = cleanText(input.q, 80);
  const limit = Math.max(1, Math.min(12, Number(input.limit) || 8));
  return {
    items: intelligence.suggest(kind, query, limit),
    query,
    kind,
    source: 'canonical-industry-graph',
  };
}

async function createRequest(account, body = {}) {
  await ensureSchema();
  const businessName = cleanText(body.businessName, 120);
  if (businessName.length < 2)
    throw studioError(400, 'Business or trading name is required', 'business_required');
  const industry = cleanText(body.industry, 120);
  const brief = cleanText(body.brief, 1200);
  const keywords = parseKeywords([
    ...parseKeywords(body.keywords),
    ...parseKeywords(body.offerings),
    ...parseKeywords(body.values),
  ]);
  const websiteUrl = cleanUrl(body.websiteUrl);
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_ITEMS) {
    throw studioError(400, `Choose between 1 and ${MAX_ITEMS} temple frames`, 'invalid_items');
  }
  const pricingPreference =
    body.pricingPreference === 'price_on_request' ? 'price_on_request' : 'complimentary';
  const seenSlots = new Set();
  const normalizedItems = body.items.map((item) => {
    const templeId = cleanText(item.templeId, 64);
    const slotId = Number(item.slotId);
    if (!/^[a-z0-9-]+$/.test(templeId) || !Number.isInteger(slotId) || seenSlots.has(slotId)) {
      throw studioError(
        400,
        'Each selection needs a distinct valid temple frame',
        'invalid_selection'
      );
    }
    seenSlots.add(slotId);
    return {
      templeId,
      slotId,
      customHeading: cleanText(item.customHeading, 80),
      customSubtitle: cleanText(item.customSubtitle, 140),
    };
  });
  const evidence = intelligence.rankTemples(
    {
      businessName,
      industry,
      domain: websiteUrl,
      brief,
      offerings: parseKeywords(body.offerings),
      values: parseKeywords(body.values),
      keywords: parseKeywords(body.keywords),
    },
    2000
  );
  const evidenceByTemple = new Map(evidence.items.map((item) => [item.slug, item]));
  for (const item of normalizedItems) {
    const match = evidenceByTemple.get(item.templeId);
    item.matchScore = Number(match?.fitScore || 0);
    item.rationale = (match?.reasons || []).slice(0, 3).map((reason) => ({
      type: reason.type,
      lead: reason.lead,
      why: reason.why,
    }));
  }
  const { validateMeta, validateCompanyName } = require('./booking-validation');
  const companyError = validateCompanyName(businessName);
  if (companyError) throw studioError(400, companyError, 'invalid_business');
  for (const item of normalizedItems) {
    const slot = await operational.get('SELECT * FROM ad_slots WHERE id = $1', [item.slotId]);
    if (!slot || slot.site_slug !== item.templeId) {
      throw studioError(400, 'A selected frame does not belong to its temple', 'invalid_selection');
    }
    if (slot.status !== 'available')
      throw studioError(409, `${slot.name} was just claimed`, 'slot_unavailable');
    const metaError = validateMeta(slot.width, item.customHeading, item.customSubtitle);
    if (metaError) throw studioError(400, metaError, 'invalid_frame_copy');
    const flagship = ARCHETYPES.find(
      (entry) => entry.id === item.templeId && entry.built !== false
    );
    if (!flagship)
      throw studioError(
        400,
        'Sponsorship is available only on built flagship temples',
        'not_flagship'
      );
  }

  const tenant = await require('./tenant-portal').provisionTenantAccount(account.email, {
    kind: 'sponsor',
  });
  const id = crypto.randomUUID();
  const publicId = `PS-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  await operational.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO sponsorship_requests
        (id, public_id, account_id, business_name, website_url, industry, brief, keywords, pricing_preference)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        publicId,
        account.id,
        businessName,
        websiteUrl,
        industry,
        brief,
        JSON.stringify(keywords),
        pricingPreference,
      ]
    );
    for (const item of normalizedItems) {
      await tx.run(
        `INSERT INTO sponsorship_request_items
          (id, request_id, temple_id, slot_id, match_score, rationale, custom_heading, custom_subtitle)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          crypto.randomUUID(),
          id,
          item.templeId,
          item.slotId,
          item.matchScore,
          JSON.stringify(item.rationale),
          item.customHeading || null,
          item.customSubtitle || null,
        ]
      );
    }
  });
  require('./product-analytics')
    .recordProductEvent('sponsorship_request_created', {
      accountId: account.id,
      properties: { count: normalizedItems.length, status: pricingPreference },
    })
    .catch(() => {});
  const [request] = await hydrateRequests([
    await operational.get('SELECT * FROM sponsorship_requests WHERE id = $1', [id]),
  ]);
  const emailApi = require('./email');
  const alerts = require('./digest-service');
  await Promise.all([
    emailApi
      .notifySponsorshipRequestReceived({
        email: account.email,
        businessName,
        publicId,
        templeCount: normalizedItems.length,
        pricingPreference,
      })
      .catch(() => {}),
    alerts.alertSponsorshipRequest(request, account).catch(() => {}),
  ]);
  return { request, accountSetupRequired: Boolean(tenant.token) };
}

async function getOwnedRequest(accountId, requestId) {
  const row = await operational.get(
    'SELECT * FROM sponsorship_requests WHERE id = $1 AND account_id = $2',
    [requestId, accountId]
  );
  if (!row) throw studioError(404, 'Sponsorship request not found', 'request_not_found');
  return row;
}

async function uploadItemCreative(account, requestId, itemId, body = {}) {
  await ensureSchema();
  const request = await getOwnedRequest(account.id, requestId);
  const item = await operational.get(
    `SELECT i.*, s.width, s.height FROM sponsorship_request_items i
      JOIN ad_slots s ON s.id = i.slot_id WHERE i.id = $1 AND i.request_id = $2`,
    [itemId, requestId]
  );
  if (!item) throw studioError(404, 'Temple selection not found', 'item_not_found');
  if (item.status !== 'pending')
    throw studioError(409, 'This selection has already been reviewed', 'already_reviewed');
  const tenant = await require('./tenant-portal').getAccountByEmail(account.email);
  if (!tenant) throw studioError(409, 'Sponsor account is not provisioned', 'tenant_not_linked');
  const staged = await require('./tenant-portal').stageSponsorshipImage(tenant.id, body.image, {
    width: item.width,
    height: item.height,
    filename: body.filename,
  });
  await operational.run(
    `UPDATE sponsorship_request_items SET creative_path = $1, creative_original_name = $2,
       updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
    [staged, cleanText(body.filename, 200) || 'creative', itemId]
  );
  await require('./digest-service')
    .alertSponsorshipCreative(
      {
        publicId: request.public_id,
        businessName: request.business_name,
      },
      { ...item, creativePath: staged },
      account
    )
    .catch(() => {});
  return { creativePath: staged };
}

async function adminListRequests({ status = null, limit = 100, offset = 0 } = {}) {
  await ensureSchema();
  const where = status ? 'WHERE r.status = $1' : '';
  const params = status ? [status] : [];
  const rows = await operational.all(
    `SELECT r.*, a.email AS account_email FROM sponsorship_requests r
      LEFT JOIN accounts a ON a.id = r.account_id ${where}
      ORDER BY r.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );
  const count = await operational.get(
    `SELECT COUNT(*) AS c FROM sponsorship_requests r ${where}`,
    params
  );
  const items = await hydrateRequests(rows);
  return {
    items: items.map((item, index) => ({ ...item, accountEmail: rows[index].account_email })),
    total: Number(count?.c || 0),
    limit,
    offset,
    policy: { defaultModel: 'complimentary', trafficThreshold: DEFAULT_TRAFFIC_THRESHOLD },
  };
}

async function trafficEvidence(requestId, threshold = DEFAULT_TRAFFIC_THRESHOLD) {
  const rows = await operational.all(
    'SELECT DISTINCT temple_id FROM sponsorship_request_items WHERE request_id = $1 AND status = $2',
    [requestId, 'pending']
  );
  const evidence = [];
  for (const row of rows) {
    const traffic = await require('./site-analytics').getTempleTraffic(row.temple_id, { days: 30 });
    const humanViews = Number(traffic.totals?.humanViews || 0);
    evidence.push({
      templeId: row.temple_id,
      periodDays: 30,
      humanViews,
      uniqueSessions: Number(traffic.totals?.uniqueSessions || 0),
      threshold,
      eligible: humanViews >= threshold,
    });
  }
  return evidence;
}

async function adminSetTerms(requestId, input = {}, actor) {
  await ensureSchema();
  const request = await operational.get('SELECT * FROM sponsorship_requests WHERE id = $1', [
    requestId,
  ]);
  if (!request) throw studioError(404, 'Sponsorship request not found', 'request_not_found');
  const pending = await operational.get(
    'SELECT COUNT(*) AS c FROM sponsorship_request_items WHERE request_id = $1 AND status = $2',
    [requestId, 'pending']
  );
  if (!Number(pending?.c)) {
    throw studioError(409, 'Every selection has already been reviewed', 'already_reviewed');
  }
  const model = input.model === 'quoted' ? 'quoted' : 'complimentary';
  const termMonths = Number(input.termMonths || 12);
  if (![1, 12].includes(termMonths))
    throw studioError(400, 'Term must be 1 or 12 months', 'invalid_terms');
  let monthlyPriceCents = null;
  let setupFeeCents = 0;
  let threshold = null;
  let evidence = null;
  if (model === 'quoted') {
    monthlyPriceCents = Math.round(Number(input.monthlyPriceCents));
    setupFeeCents = Math.round(Number(input.setupFeeCents || 0));
    threshold = Math.max(
      1,
      Math.round(Number(input.trafficThreshold) || DEFAULT_TRAFFIC_THRESHOLD)
    );
    if (!Number.isFinite(monthlyPriceCents) || monthlyPriceCents < 1 || setupFeeCents < 0) {
      throw studioError(
        400,
        'A positive monthly price and valid setup fee are required',
        'invalid_terms'
      );
    }
    evidence = await trafficEvidence(requestId, threshold);
    if (!evidence.length || evidence.some((item) => !item.eligible)) {
      throw studioError(
        409,
        'Quoted terms are blocked until every selected temple meets the 30-day human-traffic threshold',
        'traffic_threshold_not_met'
      );
    }
  }
  await operational.run(
    `UPDATE sponsorship_requests SET commercial_model = $1, monthly_price_cents = $2,
       setup_fee_cents = $3, term_months = $4, terms_note = $5, traffic_threshold = $6,
       traffic_evidence = $7, reviewed_by = $8, updated_at = CURRENT_TIMESTAMP WHERE id = $9`,
    [
      model,
      monthlyPriceCents,
      setupFeeCents,
      termMonths,
      cleanText(input.note, 1000) || null,
      threshold,
      evidence ? JSON.stringify(evidence) : null,
      actor?.user?.id || null,
      requestId,
    ]
  );
  await require('./admin-actions').logAction({
    adminUserId: actor?.user?.id || null,
    action: 'portal.sponsorship-request.terms',
    target: `sponsorship_request:${requestId}`,
    meta: { model, monthlyPriceCents, setupFeeCents, termMonths, trafficEvidence: evidence },
  });
  const [updated] = await hydrateRequests([
    await operational.get('SELECT * FROM sponsorship_requests WHERE id = $1', [requestId]),
  ]);
  return updated;
}

async function refreshRequestStatus(requestId) {
  const rows = await operational.all(
    'SELECT status FROM sponsorship_request_items WHERE request_id = $1',
    [requestId]
  );
  const statuses = rows.map((row) => row.status);
  let status = 'rejected';
  if (statuses.some((value) => value === 'awaiting_payment')) status = 'awaiting_payment';
  else if (statuses.some((value) => value === 'pending')) {
    status = statuses.some((value) => ['approved', 'awaiting_payment'].includes(value))
      ? 'partially_approved'
      : 'pending';
  } else if (statuses.some((value) => value === 'approved')) status = 'approved';
  await operational.run(
    'UPDATE sponsorship_requests SET status = $1, reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [status, requestId]
  );
  return status;
}

async function adminReviewRequest(requestId, input = {}, actor) {
  await ensureSchema();
  const request = await operational.get('SELECT * FROM sponsorship_requests WHERE id = $1', [
    requestId,
  ]);
  if (!request) throw studioError(404, 'Sponsorship request not found', 'request_not_found');
  const action = input.action;
  if (!['approve', 'reject'].includes(action))
    throw studioError(400, 'Action must be approve or reject', 'invalid_action');
  const selectedIds =
    Array.isArray(input.itemIds) && input.itemIds.length ? input.itemIds.map(String) : null;
  const rows = await operational.all(
    'SELECT * FROM sponsorship_request_items WHERE request_id = $1',
    [requestId]
  );
  const items = rows.filter((item) => !selectedIds || selectedIds.includes(item.id));
  if (!items.length) throw studioError(400, 'No matching temple selections', 'invalid_items');
  const note = cleanText(input.note, 1000) || null;
  if (action === 'approve' && request.commercial_model === 'quoted') {
    const evidence = await trafficEvidence(
      requestId,
      Number(request.traffic_threshold) || DEFAULT_TRAFFIC_THRESHOLD
    );
    if (!evidence.length || evidence.some((item) => !item.eligible)) {
      throw studioError(
        409,
        'Traffic no longer supports the quoted terms. Complimentary approval remains available.',
        'traffic_threshold_not_met'
      );
    }
  }
  const results = [];
  for (const item of items) {
    if (item.status !== 'pending') continue;
    if (action === 'reject') {
      await operational.run(
        `UPDATE sponsorship_request_items SET status = 'rejected', reviewer_note = $1,
           updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND status = 'pending'`,
        [note, item.id]
      );
      results.push({ itemId: item.id, status: 'rejected' });
      continue;
    }

    const bookings = require('./bookings');
    const adminBookings = require('./admin-booking-service');
    let bookingId = item.booking_id;
    if (!bookingId) {
      const totalCents =
        request.commercial_model === 'quoted'
          ? Number(request.setup_fee_cents || 0) +
            Number(request.monthly_price_cents || 0) * Number(request.term_months || 12)
          : 0;
      const created = await bookings.createBooking({
        slotId: item.slot_id,
        email: (
          await operational.get('SELECT email FROM accounts WHERE id = $1', [request.account_id])
        )?.email,
        companyName: request.business_name,
        websiteUrl: request.website_url,
        customHeading: item.custom_heading,
        customSubtitle: item.custom_subtitle,
        leaseMonths: Number(request.term_months || 12),
        trialMonths: 0,
        siteSlug: item.temple_id,
        status: 'pending_application',
        applicationNote: `${request.public_id} · ${request.commercial_model === 'quoted' ? 'Admin-quoted terms' : 'Complimentary founding placement'}`,
      });
      bookingId = created.id;
      await operational.run(
        `UPDATE bookings SET sponsorship_request_item_id = $1, pricing_model = $2,
           quoted_amount_cents = $3, commercial_terms = $4 WHERE id = $5`,
        [
          item.id,
          request.commercial_model,
          request.commercial_model === 'quoted' ? totalCents : 0,
          request.terms_note,
          bookingId,
        ]
      );
      await operational.run(
        'UPDATE sponsorship_request_items SET booking_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [bookingId, item.id]
      );
    }
    let currentBooking = await bookings.getBookingById(bookingId);
    let approval;
    if (currentBooking.status === 'pending_application') {
      const totalCents =
        request.commercial_model === 'quoted'
          ? Number(request.setup_fee_cents || 0) +
            Number(request.monthly_price_cents || 0) * Number(request.term_months || 12)
          : 0;
      await operational.run(
        `UPDATE bookings SET pricing_model = $1, quoted_amount_cents = $2, commercial_terms = $3,
           lease_months = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5`,
        [
          request.commercial_model,
          request.commercial_model === 'quoted' ? totalCents : 0,
          request.terms_note,
          Number(request.term_months || 12),
          bookingId,
        ]
      );
      currentBooking = await bookings.getBookingById(bookingId);
      approval = await adminBookings.approveApplication(bookingId, actor);
    } else if (
      currentBooking.pricing_model === 'complimentary' &&
      ['approved', 'pending_upload', 'pending_approval'].includes(currentBooking.status)
    ) {
      approval = { complimentary: true, status: currentBooking.status };
    } else {
      throw studioError(
        409,
        `Booking is already ${currentBooking.status}; review it in the booking pipeline`,
        'booking_already_processed'
      );
    }
    if (approval.complimentary) {
      if (item.creative_path) {
        await bookings.saveCreative(bookingId, item.creative_path, item.creative_original_name);
      } else {
        await bookings.setBookingStatus(bookingId, 'pending_upload');
      }
    }
    const nextStatus = approval.complimentary ? 'approved' : 'awaiting_payment';
    await operational.run(
      `UPDATE sponsorship_request_items SET status = $1, reviewer_note = $2,
         updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
      [nextStatus, note, item.id]
    );
    results.push({
      itemId: item.id,
      bookingId,
      status: nextStatus,
      stripeUrl: approval.stripeUrl || null,
    });
  }
  const status = await refreshRequestStatus(requestId);
  await operational.run(
    'UPDATE sponsorship_requests SET reviewer_note = $1, reviewed_by = $2 WHERE id = $3',
    [note, actor?.user?.id || null, requestId]
  );
  await require('./admin-actions').logAction({
    adminUserId: actor?.user?.id || null,
    action: `portal.sponsorship-request.${action}`,
    target: `sponsorship_request:${requestId}`,
    meta: { itemIds: items.map((item) => item.id), results, note },
  });
  return { status, results };
}

async function createCheckoutForRequest(accountId, requestId) {
  await ensureSchema();
  await getOwnedRequest(accountId, requestId);
  const pendingItems = await operational.all(
    `SELECT * FROM sponsorship_request_items
      WHERE request_id = $1 AND status = 'awaiting_payment' AND booking_id IS NOT NULL
      ORDER BY created_at ASC`,
    [requestId]
  );
  if (!pendingItems.length) {
    throw studioError(409, 'No selections are awaiting payment', 'nothing_to_pay');
  }
  const { getStripe, createBookingCheckoutSession } = require('./stripe');
  const stripe = getStripe();
  for (const item of pendingItems) {
    const booking = await operational.get('SELECT * FROM bookings WHERE id = $1', [
      item.booking_id,
    ]);
    if (booking?.status !== 'pending_payment') continue;
    if (booking.stripe_session_id) {
      try {
        const session = await stripe.checkout.sessions.retrieve(booking.stripe_session_id);
        if (session.status === 'open' && session.url) {
          return { stripeUrl: session.url, bookingId: booking.id };
        }
        if (session.payment_status === 'paid') {
          throw studioError(
            409,
            'Payment is already processing — refresh your requests in a moment.',
            'payment_processing'
          );
        }
      } catch (err) {
        if (err.status === 409) throw err;
      }
    }
    const amountCents = Number(booking.quoted_amount_cents);
    if (!Number.isFinite(amountCents) || amountCents < 1) {
      throw studioError(409, 'Quote is no longer valid — contact support.', 'invalid_quote');
    }
    const slot = await operational.get('SELECT name FROM ad_slots WHERE id = $1', [
      booking.slot_id,
    ]);
    const fresh = await createBookingCheckoutSession({
      bookingId: booking.id,
      email: booking.email,
      slotName: slot?.name || item.temple_id,
      amountCents,
      token: booking.analytics_token,
      leaseMonths: Number(booking.lease_months || 12),
      trialMonths: 0,
      siteSlug: item.temple_id,
    });
    await require('./bookings').updateBookingStripeSession(booking.id, fresh.sessionId);
    return { stripeUrl: fresh.sessionUrl, bookingId: booking.id };
  }
  throw studioError(409, 'No payable booking is ready for checkout', 'nothing_to_pay');
}

module.exports = {
  DEFAULT_TRAFFIC_THRESHOLD,
  MAX_ITEMS,
  ensureSchema,
  matchTemples,
  suggestTokens,
  createRequest,
  listOwnRequests,
  uploadItemCreative,
  createCheckoutForRequest,
  adminListRequests,
  adminSetTerms,
  adminReviewRequest,
  trafficEvidence,
};
