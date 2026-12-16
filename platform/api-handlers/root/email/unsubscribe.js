const { setCors } = require('../../../../api/_utils');
const engagement = require('../../../api/email-engagement');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const token = req.method === 'GET' ? req.query.token : req.body?.token;
  const preferences = await engagement.setPreferencesForToken(token, false);
  if (!preferences) {
    if (req.method === 'POST')
      return res.status(404).json({ error: 'This unsubscribe link is invalid.' });
    return res
      .status(404)
      .send('<!doctype html><title>PuniCodex</title><p>This unsubscribe link is invalid.</p>');
  }
  if (req.method === 'POST') return res.json({ ok: true, subscribed: false });
  return res.status(200).send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Unsubscribed — PuniCodex</title></head>
<body style="margin:0;background:#08090b;color:#e8e4dc;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box">
<main style="max-width:520px;text-align:center"><img src="/assets/brand/01-logos/punicodex-lockup-horizontal-gold.png" alt="PuniCodex" style="width:260px;max-width:100%;height:auto"><h1 style="font-family:Georgia,serif;color:#d4af37;font-weight:400">You are unsubscribed.</h1><p style="line-height:1.7;color:#aaa398">The Unicode Herald will no longer arrive at this address. Transactional messages about orders, patronage, sponsorships, or account security remain unaffected.</p><p><a href="/email/preferences/?token=${encodeURIComponent(req.query.token || '')}" style="color:#d4af37">Manage or restore your subscription</a></p></main></body></html>`);
};
