const crypto = require('node:crypto');
const operational = require('../db/operational');
const migration = require('../db/migrate-patronage-studio');
const intelligence = require('./sponsorship-intelligence');
const sponsorBrain = require('./sponsor-brain');
const patronService = require('./patron-service');
const { ARCHETYPES } = require('../../js/archetypes-v2.js');
const { LEXICON } = require('../../type/js/lexicon.js');

const MAX_TEMPLES = 12;
const MONTHLY_CENTS = 500;
let schemaPromise = null;

const BUILT = new Map(
  ARCHETYPES.filter((item) => item.built !== false).map((item) => [item.id, item])
);
const ENTRIES = new Map(LEXICON.map((item) => [item.id, item]));

function patronageError(status, message, code) {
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

function parseList(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(source.map((item) => cleanText(item, 60)).filter(Boolean))].slice(0, 16);
}

function templeShape(templeId) {
  const entry = ENTRIES.get(templeId) || {};
  const archetype = BUILT.get(templeId) || {};
  return {
    templeId,
    name: entry.unicode || templeId,
    pantheon: entry.pantheon || '',
    tagline: archetype.tagline || '',
    domain: archetype.domainUnicode || null,
  };
}

async function matchTemples(account, input = {}) {
  await ensureSchema();
  const values = parseList(input.values || input.interests);
  const keywords = parseList(input.keywords);
  const brief = cleanText(input.brief, 1200);
  const relatedTo = BUILT.has(input.relatedTo) ? input.relatedTo : null;
  const ranked = intelligence.rankTemples({ values, keywords, brief, relatedTo }, 2000);
  const query = sponsorBrain.normalize(cleanText(input.q, 100));
  const pantheon = sponsorBrain.normalize(cleanText(input.pantheon, 80));
  const selected = ranked.items
    .filter((item) => {
      if (!BUILT.has(item.slug)) return false;
      const entry = ENTRIES.get(item.slug) || {};
      if (pantheon && sponsorBrain.normalize(entry.pantheon) !== pantheon) return false;
      return (
        !query ||
        sponsorBrain
          .normalize(`${entry.unicode || item.slug} ${item.slug} ${entry.pantheon || ''}`)
          .includes(query)
      );
    })
    .slice(0, 96);
  const [counts, own] = await Promise.all([
    operational.all(
      "SELECT temple_id, COUNT(*) AS count FROM patrons WHERE status = 'active' GROUP BY temple_id"
    ),
    operational.all('SELECT temple_id, status FROM patrons WHERE LOWER(email) = $1', [
      String(account.email || '').toLowerCase(),
    ]),
  ]);
  const activeCounts = new Map(counts.map((row) => [row.temple_id, Number(row.count)]));
  const ownByTemple = new Map();
  for (const row of own) {
    if (row.status === 'active') ownByTemple.set(row.temple_id, 'active');
    else if (row.status === 'pending_payment' && !ownByTemple.has(row.temple_id)) {
      ownByTemple.set(row.temple_id, 'pending_payment');
    }
  }
  const items = selected.map((match) => {
    const activeCount = activeCounts.get(match.slug) || 0;
    const reasons = match.reasons.length ? match.reasons : match.composed ? [match.composed] : [];
    return {
      ...templeShape(match.slug),
      meaning: ENTRIES.get(match.slug)?.meaning || '',
      score: match.score,
      fitScore: match.fitScore,
      matchLabel: match.matchLabel,
      reasons: reasons.slice(0, 3).map((reason) => ({ lead: reason.lead, why: reason.why })),
      signals: match.signals || [],
      sharedPatterns: match.sharedPatterns || [],
      activeCount,
      remaining: Math.max(0, patronService.PATRON_LIMIT_PER_TEMPLE - activeCount),
      ownStatus: ownByTemple.get(match.slug) || null,
      monthlyCents: MONTHLY_CENTS,
    };
  });
  return {
    items,
    profile: ranked.profile,
    engine: ranked.engine,
    policy: {
      monthlyCents: MONTHLY_CENTS,
      limitPerTemple: patronService.PATRON_LIMIT_PER_TEMPLE,
      maxTemples: MAX_TEMPLES,
      checkoutModel: 'sequential_subscriptions',
      description:
        'Choose up to twelve temples. Each has an independent $5 monthly subscription, completed one at a time through Stripe so every plaque can be managed independently.',
    },
  };
}

async function ownedPlan(accountId, planId) {
  const row = await operational.get(
    'SELECT * FROM patronage_plans WHERE id = $1 AND account_id = $2',
    [planId, accountId]
  );
  if (!row) throw patronageError(404, 'Patronage plan not found', 'plan_not_found');
  return row;
}

async function hydratePlan(row) {
  const items = await operational.all(
    `SELECT i.*, p.status AS patron_status
       FROM patronage_plan_items i
       LEFT JOIN patrons p ON p.id = i.patron_id
      WHERE i.plan_id = $1 ORDER BY i.position ASC`,
    [row.id]
  );
  for (const item of items) {
    if (item.patron_status === 'active' && item.status !== 'active') {
      await operational.run(
        "UPDATE patronage_plan_items SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [item.id]
      );
      item.status = 'active';
    }
  }
  const completed = items.filter((item) => item.status === 'active').length;
  let status = row.status;
  if (items.length && completed === items.length && status !== 'completed') {
    status = 'completed';
    await operational.run(
      "UPDATE patronage_plans SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [row.id]
    );
  }
  return {
    id: row.id,
    publicId: row.public_id,
    status,
    displayName: row.display_name,
    title: row.title || '',
    message: row.message || '',
    socialPlatform: row.social_platform || null,
    socialUrl: row.social_url || null,
    monthlyCents: Number(row.amount_cents),
    totalMonthlyCents: Number(row.amount_cents) * completed,
    completed,
    total: items.length,
    createdAt: row.created_at,
    items: items.map((item) => ({
      id: item.id,
      ...templeShape(item.temple_id),
      position: Number(item.position),
      patronId: item.patron_id ? Number(item.patron_id) : null,
      status: item.status,
      patronStatus: item.patron_status || null,
      hasCheckout: Boolean(item.stripe_session_id),
    })),
  };
}

async function listPlans(accountId) {
  await ensureSchema();
  const rows = await operational.all(
    'SELECT * FROM patronage_plans WHERE account_id = $1 ORDER BY created_at DESC LIMIT 30',
    [accountId]
  );
  const plans = [];
  for (const row of rows) plans.push(await hydratePlan(row));
  return plans;
}

async function createPlan(account, body = {}) {
  await ensureSchema();
  const displayName = cleanText(body.displayName, 48);
  if (displayName.length < 2) {
    throw patronageError(
      400,
      'Choose the name to engrave on your plaques',
      'display_name_required'
    );
  }
  const templeIds = [...new Set(Array.isArray(body.templeIds) ? body.templeIds : [])].slice(0, 20);
  if (!templeIds.length || templeIds.length > MAX_TEMPLES) {
    throw patronageError(400, `Choose between 1 and ${MAX_TEMPLES} temples`, 'invalid_temples');
  }
  for (const templeId of templeIds) {
    if (!BUILT.has(templeId)) {
      throw patronageError(
        400,
        'Patronage is available only on built flagship temples',
        'not_flagship'
      );
    }
    if (await patronService.isPatronLimitReached(templeId)) {
      throw patronageError(409, `${templeShape(templeId).name} has no open plaques`, 'temple_full');
    }
  }
  const existing = await operational.all(
    `SELECT temple_id, status FROM patrons
      WHERE LOWER(email) = $1 AND status IN ('active', 'pending_payment')`,
    [String(account.email || '').toLowerCase()]
  );
  const duplicate = existing.find((row) => templeIds.includes(row.temple_id));
  if (duplicate) {
    throw patronageError(
      409,
      `You already have a ${duplicate.status === 'active' ? 'patronage' : 'pending checkout'} at ${templeShape(duplicate.temple_id).name}`,
      'duplicate_patronage'
    );
  }

  await require('./tenant-portal').provisionTenantAccount(account.email, { kind: 'patron' });
  const records = [];
  for (const templeId of templeIds) {
    records.push(
      await patronService.createPatronCheckoutRecord({
        templeId,
        email: account.email,
        displayName,
        title: cleanText(body.title, 48),
        message: cleanText(body.message, 120),
        amountCents: MONTHLY_CENTS,
        socialPlatform: cleanText(body.socialPlatform, 30),
        socialUrl: cleanText(body.socialUrl, 500),
      })
    );
  }
  const id = crypto.randomUUID();
  const publicId = `PP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  await operational.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO patronage_plans
        (id, public_id, account_id, email, display_name, title, message, social_platform, social_url, amount_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        publicId,
        account.id,
        account.email,
        displayName,
        cleanText(body.title, 48) || null,
        cleanText(body.message, 120) || null,
        records[0].socialPlatform,
        records[0].socialUrl,
        MONTHLY_CENTS,
      ]
    );
    for (let index = 0; index < records.length; index++) {
      await tx.run(
        `INSERT INTO patronage_plan_items (id, plan_id, temple_id, position, patron_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [crypto.randomUUID(), id, templeIds[index], index + 1, records[index].id]
      );
    }
  });
  return hydratePlan(await ownedPlan(account.id, id));
}

async function checkoutNext(account, planId) {
  await ensureSchema();
  const plan = await ownedPlan(account.id, planId);
  if (plan.status === 'cancelled') {
    throw patronageError(409, 'This plan has been closed', 'plan_closed');
  }
  await hydratePlan(plan);
  const items = await operational.all(
    `SELECT i.*, p.status AS patron_status, p.temple_id
       FROM patronage_plan_items i JOIN patrons p ON p.id = i.patron_id
      WHERE i.plan_id = $1 ORDER BY i.position ASC`,
    [planId]
  );
  const item = items.find(
    (entry) => entry.patron_status !== 'active' && entry.status !== 'cancelled'
  );
  if (!item) throw patronageError(409, 'Every temple in this plan is active', 'plan_completed');

  if (item.stripe_session_id) {
    try {
      const session = await require('./stripe')
        .getStripe()
        .checkout.sessions.retrieve(item.stripe_session_id);
      if (session.status === 'open' && session.url) {
        return {
          sessionUrl: session.url,
          sessionId: session.id,
          patronId: Number(item.patron_id),
          templeId: item.temple_id,
          position: Number(item.position),
          total: items.length,
        };
      }
      if (session.payment_status === 'paid') {
        throw patronageError(
          409,
          'Payment is being confirmed. Refresh in a moment.',
          'payment_processing'
        );
      }
      await operational.run(
        "UPDATE patronage_plan_items SET status = 'pending_checkout', stripe_session_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [item.id]
      );
      item.status = 'pending_checkout';
      item.stripe_session_id = null;
    } catch (err) {
      if (err.status) throw err;
    }
  }

  if (item.status === 'checkout_open') {
    const updatedAt = new Date(item.updated_at).getTime();
    if (Number.isFinite(updatedAt) && Date.now() - updatedAt < 120000) {
      throw patronageError(409, 'Checkout is already being prepared', 'checkout_in_progress');
    }
    await operational.run(
      "UPDATE patronage_plan_items SET status = 'pending_checkout' WHERE id = $1",
      [item.id]
    );
    item.status = 'pending_checkout';
  }
  const claimed = await operational.run(
    "UPDATE patronage_plan_items SET status = 'checkout_open', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending_checkout'",
    [item.id]
  );
  if (!claimed.changes) {
    throw patronageError(409, 'Checkout is already being prepared', 'checkout_in_progress');
  }
  try {
    const session = await require('./stripe').createPatronCheckoutSession({
      patronId: Number(item.patron_id),
      templeId: item.temple_id,
      planId,
      siteName: templeShape(item.temple_id).name,
    });
    await operational.run(
      'UPDATE patronage_plan_items SET stripe_session_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [session.sessionId, item.id]
    );
    return {
      ...session,
      templeId: item.temple_id,
      position: Number(item.position),
      total: items.length,
    };
  } catch (err) {
    await operational.run(
      "UPDATE patronage_plan_items SET status = 'pending_checkout', stripe_session_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [item.id]
    );
    throw err;
  }
}

async function cancelPlan(accountId, planId) {
  await ensureSchema();
  const plan = await ownedPlan(accountId, planId);
  const pending = await operational.all(
    `SELECT p.id FROM patronage_plan_items i JOIN patrons p ON p.id = i.patron_id
      WHERE i.plan_id = $1 AND p.status = 'pending_payment'`,
    [planId]
  );
  for (const row of pending) await patronService.setPatronStatus(row.id, 'cancelled');
  await operational.run(
    "UPDATE patronage_plan_items SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE plan_id = $1 AND status != 'active'",
    [planId]
  );
  await operational.run(
    "UPDATE patronage_plans SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
    [planId]
  );
  return hydratePlan(await ownedPlan(accountId, plan.id));
}

module.exports = {
  MAX_TEMPLES,
  MONTHLY_CENTS,
  ensureSchema,
  matchTemples,
  createPlan,
  listPlans,
  checkoutNext,
  cancelPlan,
};
