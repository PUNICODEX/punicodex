const { setCors } = require('../../../../api/_utils');
const engagement = require('../../../api/email-engagement');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!['GET', 'POST', 'PUT'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const token = req.method === 'GET' ? req.query.token : req.body?.token;
  if (req.method === 'GET') {
    const preferences = await engagement.preferencesForToken(token);
    if (!preferences) return res.status(404).json({ error: 'This preference link is invalid.' });
    return res.json(preferences);
  }
  if (typeof req.body?.subscribed !== 'boolean') {
    return res.status(400).json({ error: 'subscribed must be true or false' });
  }
  const preferences = await engagement.setPreferencesForToken(token, req.body.subscribed);
  if (!preferences) return res.status(404).json({ error: 'This preference link is invalid.' });
  return res.json({ ok: true, ...preferences });
};
