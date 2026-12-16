/**
 * PuniCodex — Newsletter subscription endpoint.
 * POST /api/newsletter/subscribe { email, phone?, source?, _hp? }
 * Explicit opt-in, durable preferences, signed unsubscribe links, and a
 * best-effort branded welcome letter. Phone is strictly optional.
 */

const crypto = require('node:crypto');
const engagement = require('../../../api/email-engagement.js');

const RATE_LIMIT = 4;
const WINDOW_MS = 60 * 60 * 1000;
const hits = new Map();

function clientIp(req) {
  return (
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown'
  );
}

function rateLimited(ip) {
  const now = Date.now();
  const windowStart = now - (now % WINDOW_MS);
  const key = `${ip}:${windowStart}`;
  const count = (hits.get(key) || 0) + 1;
  hits.set(key, count);
  if (hits.size > 10000) hits.clear();
  return count > RATE_LIMIT;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', 'https://punicodex.com');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (rateLimited(clientIp(req))) {
    return res
      .status(429)
      .json({ error: 'Too many attempts — please wait a while and try again.' });
  }

  const { email, phone, source, _hp } = req.body || {};
  if (_hp) return res.status(200).json({ ok: true });

  const normalized = engagement.normalizeEmail(email);
  if (!engagement.validEmail(normalized)) {
    return res.status(400).json({ error: 'Please provide a valid email address.' });
  }
  if (phone && (typeof phone !== 'string' || phone.replace(/[^\d+]/g, '').length < 7)) {
    return res.status(400).json({
      error: 'That phone number looks incomplete — it is optional, so you can also leave it empty.',
    });
  }

  const ipHash = crypto.createHash('sha256').update(clientIp(req)).digest('hex').slice(0, 16);
  const result = await engagement.subscribe({
    email: normalized,
    phone: phone ? phone.trim().slice(0, 32) : null,
    source: (source || 'site').slice(0, 40),
    ipHash,
  });
  return res.status(result.status || 200).json(result);
};
