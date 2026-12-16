const crypto = require('node:crypto');
const operational = require('../db/operational');
const { getDb } = require('../db/connection');
const migrateNewsletter = require('../db/migrate-newsletter');
const engagementMigration = require('../db/migrate-email-engagement');
const email = require('./email');

const PLATFORM_URL = process.env.PLATFORM_URL || 'https://punicodex.com';
const WELCOME_SNIPPETS = [
  'The acute on Apóllōn falls on the second syllable — Greek Ἀπόλλων never stresses the first alpha.',
  'Old Norse ð (eth) is the voiced dental fricative, as in English “this” — Hermóðr keeps it where English lost it.',
  'IAST never writes ē — Sanskrit e and o are inherently long, which is why Kārttikeya, not Kārttikēya, is the correct form.',
  'The circumflex does double duty: one mark recording both the pitch accent and the long vowel beneath it.',
];

let schemaPromise = null;
function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (operational.isPostgres()) {
        await engagementMigration.runMigration();
      } else {
        const db = getDb();
        migrateNewsletter(db);
        engagementMigration.migrate(db);
      }
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function validEmail(value) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

function secret() {
  return (
    process.env.EMAIL_PREFERENCES_SECRET ||
    process.env.RESEND_API_KEY ||
    process.env.CRON_SECRET ||
    'punicodex-local-email-preferences'
  );
}

function signature(value) {
  return crypto.createHmac('sha256', secret()).update(value).digest('base64url');
}

function preferenceToken(value) {
  const normalized = normalizeEmail(value);
  return `${Buffer.from(normalized).toString('base64url')}.${signature(normalized)}`;
}

function emailFromToken(token) {
  if (typeof token !== 'string') return null;
  const [encoded, supplied] = token.split('.');
  if (!encoded || !supplied) return null;
  let value;
  try {
    value = normalizeEmail(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!validEmail(value)) return null;
  const expected = signature(value);
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? value : null;
}

function preferenceUrls(value) {
  const token = preferenceToken(value);
  return {
    preferencesUrl: `${PLATFORM_URL}/email/preferences/?token=${encodeURIComponent(token)}`,
    unsubscribeUrl: `${PLATFORM_URL}/api/email/unsubscribe/?token=${encodeURIComponent(token)}`,
  };
}

async function sendHeraldWelcome(value) {
  const snippet = WELCOME_SNIPPETS[crypto.randomInt(WELCOME_SNIPPETS.length)];
  const links = preferenceUrls(value);
  return email.sendEmail({
    to: value,
    subject: 'Welcome to The Unicode Herald',
    design: 'marketing',
    preheader: 'Temple news, scholarly features, and careful dispatches from the Unicode Pantheon.',
    ...links,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;color:#17130c">
      <p style="margin:0 0 10px;font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#8a6d1f">The Unicode Herald</p>
      <h1 style="margin:0 0 18px;font-family:Georgia,serif;font-size:30px;font-weight:400">You are on the list.</h1>
      <p style="font-size:16px;line-height:1.7">Expect temple news, scholarly features, new releases, and occasional sponsor showcases. Every dispatch is written to reward your attention.</p>
      <div style="margin:24px 0;padding:18px;border-left:3px solid #d4af37;background:#efe8d7;font-family:Georgia,serif;font-size:17px;line-height:1.65;font-style:italic">${email.escapeHtml(snippet)}</div>
      <p style="margin:26px 0"><a href="${PLATFORM_URL}/herald/" style="display:inline-block;background:#d4af37;color:#08090b;padding:14px 24px;text-decoration:none;border-radius:7px;font-weight:700">Explore the Herald</a></p>
      <p style="color:#625e56;font-size:12px;line-height:1.7">You subscribed to The Unicode Herald. Manage your preferences or unsubscribe at any time using the links below.</p>
    </div>`,
    text: `You are on the list for The Unicode Herald.\n\n${snippet}\n\nExplore: ${PLATFORM_URL}/herald/\nPreferences: ${links.preferencesUrl}\nUnsubscribe: ${links.unsubscribeUrl}`,
  });
}

async function subscribe({ email: value, phone = null, source = 'site', ipHash = null }) {
  await ensureSchema();
  const normalized = normalizeEmail(value);
  if (!validEmail(normalized))
    return { ok: false, status: 400, error: 'Please provide a valid email address.' };
  const existing = await operational.get('SELECT * FROM newsletter_subscribers WHERE email = $1', [
    normalized,
  ]);
  if (existing && Number(existing.confirmed) === 1 && !existing.unsubscribed_at) {
    return { ok: true, alreadySubscribed: true };
  }
  if (existing) {
    await operational.run(
      `UPDATE newsletter_subscribers SET phone = $2, source = $3, confirmed = 1,
         unsubscribed_at = NULL, updated_at = CURRENT_TIMESTAMP, confirmed_at = CURRENT_TIMESTAMP
       WHERE email = $1`,
      [phone, String(source || 'site').slice(0, 40), normalized]
    );
  } else {
    await operational.run(
      `INSERT INTO newsletter_subscribers
         (email, phone, source, confirmed, ip_hash, confirmed_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [normalized, phone, String(source || 'site').slice(0, 40), ipHash]
    );
  }
  const delivery = await sendHeraldWelcome(normalized).catch((error) => ({
    success: false,
    error: error.message,
  }));
  if (delivery.success) {
    await operational.run(
      'UPDATE newsletter_subscribers SET welcome_sent_at = CURRENT_TIMESTAMP WHERE email = $1',
      [normalized]
    );
  }
  return { ok: true, resubscribed: Boolean(existing), delivery };
}

async function preferencesForToken(token) {
  await ensureSchema();
  const value = emailFromToken(token);
  if (!value) return null;
  const row = await operational.get('SELECT * FROM newsletter_subscribers WHERE email = $1', [
    value,
  ]);
  return {
    email: value,
    subscribed: Boolean(row && Number(row.confirmed) === 1 && !row.unsubscribed_at),
    preferencesUrl: preferenceUrls(value).preferencesUrl,
  };
}

async function setPreferencesForToken(token, subscribed) {
  const current = await preferencesForToken(token);
  if (!current) return null;
  await operational.run(
    `UPDATE newsletter_subscribers SET confirmed = $2,
       unsubscribed_at = CASE WHEN $2 = 1 THEN NULL ELSE CURRENT_TIMESTAMP END,
       updated_at = CURRENT_TIMESTAMP
     WHERE email = $1`,
    [subscribed ? 1 : 0, subscribed ? 1 : 0, current.email]
  );
  return { ...current, subscribed: Boolean(subscribed) };
}

function validateCampaign(input = {}) {
  const title = String(input.title || '').trim();
  const subject = String(input.subject || '').trim();
  const bodyText = String(input.bodyText || '').trim();
  const releaseUrl = String(input.releaseUrl || '').trim();
  if (title.length < 2 || title.length > 140) {
    throw Object.assign(new Error('Title must be between 2 and 140 characters'), { status: 400 });
  }
  if (subject.length < 2 || subject.length > 160) {
    throw Object.assign(new Error('Subject must be between 2 and 160 characters'), { status: 400 });
  }
  if (bodyText.length < 2 || bodyText.length > 12000) {
    throw Object.assign(new Error('Release copy must be between 2 and 12,000 characters'), {
      status: 400,
    });
  }
  if (releaseUrl && !/^https:\/\//i.test(releaseUrl)) {
    throw Object.assign(new Error('Release URL must use HTTPS'), { status: 400 });
  }
  return { title, subject, bodyText, releaseUrl: releaseUrl || null };
}

function campaignContent(campaign, links) {
  const paragraphs = campaign.bodyText
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map(
      (paragraph) =>
        `<p style="font-size:16px;line-height:1.75;margin:0 0 16px">${email.escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`
    )
    .join('');
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#17130c">
    <p style="margin:0 0 10px;font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#8a6d1f">The Unicode Herald · New release</p>
    <h1 style="margin:0 0 20px;font-family:Georgia,serif;font-size:30px;line-height:1.25;font-weight:400">${email.escapeHtml(campaign.title)}</h1>
    ${paragraphs}
    ${campaign.releaseUrl ? `<p style="margin:28px 0"><a href="${email.escapeHtml(campaign.releaseUrl)}" style="display:inline-block;background:#d4af37;color:#08090b;padding:14px 24px;text-decoration:none;border-radius:7px;font-weight:700">Read the release</a></p>` : ''}
    <p style="margin-top:26px;color:#625e56;font-size:12px;line-height:1.7">You receive The Unicode Herald because you subscribed. <a href="${links.preferencesUrl}" style="color:#8a6d1f">Manage preferences</a> or <a href="${links.unsubscribeUrl}" style="color:#8a6d1f">unsubscribe</a>.</p>
  </div>`;
}

async function sendCampaignEmail(campaign, recipient, preview = false) {
  const links = preferenceUrls(recipient);
  return email.sendEmail({
    to: recipient,
    subject: preview ? `[Preview] ${campaign.subject}` : campaign.subject,
    design: 'marketing',
    preheader: campaign.bodyText.slice(0, 140),
    ...links,
    html: campaignContent(campaign, links),
    text: `${campaign.title}\n\n${campaign.bodyText}\n\n${campaign.releaseUrl || ''}\n\nPreferences: ${links.preferencesUrl}\nUnsubscribe: ${links.unsubscribeUrl}`,
  });
}

async function previewCampaign(input, recipient) {
  const campaign = validateCampaign(input);
  return sendCampaignEmail(campaign, recipient, true);
}

async function createCampaign(input, createdBy) {
  await ensureSchema();
  const campaign = validateCampaign(input);
  const id = crypto.randomUUID();
  await operational.run(
    `INSERT INTO email_campaigns (id, title, subject, body_text, release_url, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      campaign.title,
      campaign.subject,
      campaign.bodyText,
      campaign.releaseUrl,
      createdBy || null,
    ]
  );
  return operational.get('SELECT * FROM email_campaigns WHERE id = $1', [id]);
}

async function processCampaign(campaignId, { limit = 200 } = {}) {
  await ensureSchema();
  const campaignRow = await operational.get('SELECT * FROM email_campaigns WHERE id = $1', [
    campaignId,
  ]);
  if (!campaignRow) throw Object.assign(new Error('Campaign not found'), { status: 404 });
  const campaign = {
    ...campaignRow,
    bodyText: campaignRow.body_text,
    releaseUrl: campaignRow.release_url,
  };
  if (campaign.status === 'completed')
    return { id: campaignId, status: 'completed', sent: 0, failed: 0 };
  const recipients = await operational.all(
    `SELECT s.email FROM newsletter_subscribers s
       LEFT JOIN email_deliveries d ON d.campaign_id = $1 AND d.email = s.email
      WHERE s.confirmed = 1 AND s.unsubscribed_at IS NULL AND d.id IS NULL
      ORDER BY s.id ASC LIMIT $2`,
    [campaignId, Math.max(1, Math.min(500, Number(limit) || 200))]
  );
  const result = { id: campaignId, sent: 0, failed: 0, skipped: 0 };
  for (const recipient of recipients) {
    const value = normalizeEmail(recipient.email);
    const claim = await operational.run(
      `INSERT INTO email_deliveries (campaign_id, email) VALUES ($1, $2)
       ON CONFLICT(campaign_id, email) DO NOTHING`,
      [campaignId, value]
    );
    if (!claim.changes) {
      result.skipped++;
      continue;
    }
    try {
      const delivery = await sendCampaignEmail(campaign, value);
      if (!delivery.success) throw new Error(delivery.error || 'Delivery failed');
      await operational.run(
        "UPDATE email_deliveries SET status = 'sent', sent_at = CURRENT_TIMESTAMP WHERE campaign_id = $1 AND email = $2",
        [campaignId, value]
      );
      result.sent++;
    } catch (error) {
      await operational.run(
        "UPDATE email_deliveries SET status = 'failed', error = $3 WHERE campaign_id = $1 AND email = $2",
        [String(error.message || error).slice(0, 500), campaignId, value]
      );
      result.failed++;
    }
  }
  const pending = await operational.get(
    'SELECT COUNT(*) AS c FROM newsletter_subscribers s LEFT JOIN email_deliveries d ON d.campaign_id = $1 AND d.email = s.email WHERE s.confirmed = 1 AND s.unsubscribed_at IS NULL AND d.id IS NULL',
    [campaignId]
  );
  const status = Number(pending?.c || 0) === 0 ? 'completed' : 'sending';
  await operational.run(
    "UPDATE email_campaigns SET status = $2, completed_at = CASE WHEN $2 = 'completed' THEN CURRENT_TIMESTAMP ELSE NULL END WHERE id = $1",
    [status, status, campaignId]
  );
  return { ...result, status };
}

async function listCampaigns() {
  await ensureSchema();
  return operational.all(
    `SELECT c.id, c.title, c.subject, c.status, c.created_at, c.completed_at,
       (SELECT COUNT(*) FROM email_deliveries d WHERE d.campaign_id = c.id AND d.status = 'sent') AS sent,
       (SELECT COUNT(*) FROM email_deliveries d WHERE d.campaign_id = c.id AND d.status = 'failed') AS failed
     FROM email_campaigns c ORDER BY c.created_at DESC LIMIT 30`
  );
}

module.exports = {
  ensureSchema,
  normalizeEmail,
  validEmail,
  preferenceToken,
  emailFromToken,
  preferenceUrls,
  sendHeraldWelcome,
  subscribe,
  preferencesForToken,
  setPreferencesForToken,
  validateCampaign,
  previewCampaign,
  createCampaign,
  processCampaign,
  listCampaigns,
};
