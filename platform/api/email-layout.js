const PLATFORM_URL = process.env.PLATFORM_URL || 'https://punicodex.com';

function escapeAttribute(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderEmailLayout({
  content,
  subject,
  preheader,
  preferencesUrl = null,
  unsubscribeUrl = null,
}) {
  const preview = escapeAttribute(preheader || subject || 'PuniCodex');
  const title = escapeAttribute(subject || 'PuniCodex');
  const logo = `${PLATFORM_URL}/assets/brand/01-logos/punicodex-lockup-horizontal-gold.png`;
  const preferenceLinks = unsubscribeUrl
    ? `<a href="${escapeAttribute(preferencesUrl || unsubscribeUrl)}" style="color:#c9b984;text-decoration:underline">Email preferences</a><span style="color:#5f5a50">&nbsp;&nbsp;·&nbsp;&nbsp;</span><a href="${escapeAttribute(unsubscribeUrl)}" style="color:#c9b984;text-decoration:underline">Unsubscribe</a><span style="color:#5f5a50">&nbsp;&nbsp;·&nbsp;&nbsp;</span>`
    : '';
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="x-apple-disable-message-reformatting">
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#08090b">
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${preview}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;background:#08090b">
    <tr><td align="center" style="padding:32px 12px">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:100%;max-width:600px;border-collapse:separate;border-spacing:0">
        <tr><td style="padding:0 20px 22px;text-align:left">
          <a href="${escapeAttribute(PLATFORM_URL)}" style="text-decoration:none"><img src="${escapeAttribute(logo)}" width="260" alt="PuniCodex — The Unicode Pantheon" style="display:block;width:260px;max-width:100%;height:auto;border:0"></a>
        </td></tr>
        <tr><td style="height:2px;line-height:2px;font-size:0;background:linear-gradient(90deg,#8f6b20,#f0d878,#8f6b20)">&nbsp;</td></tr>
        <tr><td style="background:#f8f5ee;border:1px solid #302a1c;border-top:0;border-radius:0 0 16px 16px;padding:34px 30px 30px">
          ${content}
        </td></tr>
        <tr><td style="padding:22px 20px 0;text-align:center;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.7;color:#8e897e">
          <p style="margin:0 0 8px">The original names of the gods, restored to the digital realm.</p>
          <p style="margin:0">${preferenceLinks}<a href="${escapeAttribute(`${PLATFORM_URL}/contact/`)}" style="color:#c9b984;text-decoration:underline">Contact</a><span style="color:#5f5a50">&nbsp;&nbsp;·&nbsp;&nbsp;</span><a href="${escapeAttribute(`${PLATFORM_URL}/privacy/`)}" style="color:#c9b984;text-decoration:underline">Privacy</a></p>
          <p style="margin:10px 0 0;color:#625e56">© 2026 PuniCodex. All rites reserved.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

module.exports = { renderEmailLayout };
