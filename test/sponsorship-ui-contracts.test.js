/**
 * Sponsorship UI Source Contract Tests
 *
 * Source-level contracts for the sponsorship flow's UI layer (the repo's
 * service-worker.test.js idiom). Deliberately NOT re-asserted here (covered
 * by existing suites): the temple modal availability gate and slots-failure
 * toast (flagship-slots.test.js), the studio dropzone + publish/pause/meta
 * controls (creative-studio.test.js), the approve-live route registration
 * and Creative Review tab presence (admin-creative-review.test.js), the
 * dashboard queue keys and shell badge (admin-command-notifications.test.js).
 *
 * What this suite adds: the modal step-map coherence (every showStep target
 * exists — the blank-application-modal regression), the application-step
 * copy/error wiring, slots payload passthrough, account-page version-pin
 * coherence, friendly API error fallback, loading/empty states, and the
 * Creative Review card geometry/zoom contracts.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const flagshipJs = read('templates/flagship/flagship.js');
const flagshipHtml = read('templates/flagship/index.html');
const flagshipCss = read('templates/flagship/flagship.css');
const sponsorshipHtml = read('account/sponsorship/index.html');
const sponsorshipJs = read('account/sponsorship/sponsorship.js');
const sponsorshipCss = read('account/sponsorship/sponsorship.css');
const patronageHtml = read('account/patronage/index.html');
const patronageJs = read('account/patronage/patronage.js');
const sandboxJs = read('account/sandbox.js');
const indexJs = read('account/index.js');
const brandJs = read('account/brand/brand.js');
const bookingsJs = read('account/bookings/bookings.js');
const leasingHtml = read('platform/public/admin-portal/leasing/index.html');
const portalJs = read('platform/public/admin-portal/portal.js');
const commandHtml = read('platform/public/admin-portal/index.html');
const bookingUpload = read('platform/api/booking-upload.js');
const bookingService = read('platform/api/booking-service.js');

const ACCOUNT_PAGES = [
  'account/index.html',
  'account/bookings/index.html',
  'account/brand/index.html',
  'account/slot/index.html',
  'account/login/index.html',
  'account/orders/index.html',
  'account/institution/index.html',
  'account/initiation/index.html',
  'account/sponsorship/index.html',
  'account/patronage/index.html',
  'account/education/index.html',
];

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ── Temple booking modal ─────────────────────────────────────

test('every showStep target exists in the steps map AND the template', () => {
  // Regression: showStep('apply') ran with no steps.apply entry — the
  // takeover application modal went blank after email verification.
  // Scope to the booking modal: the patron modal has its own showStep.
  const patronIdx = flagshipJs.indexOf("document.getElementById('patron-modal')");
  const bookingSrc = patronIdx === -1 ? flagshipJs : flagshipJs.slice(0, patronIdx);
  const calls = new Set();
  for (const m of bookingSrc.matchAll(/showStep\('([^']+)'\)/g)) calls.add(m[1]);
  assert.ok(calls.size > 0, 'no showStep calls found — parser drifted');
  for (const name of calls) {
    assert.ok(
      new RegExp(`\\b${name}: document\\.getElementById\\('booking-step-`).test(flagshipJs),
      `steps map is missing '${name}'`
    );
    assert.ok(
      flagshipHtml.includes(`id="booking-step-${name}"`),
      `template is missing booking-step-${name}`
    );
  }
});

test('the application step reports errors in its own box, not the hidden step-1 box', () => {
  assert.match(flagshipHtml, /id="booking-apply-error"/);
  assert.match(flagshipJs, /function showApplyError\(/);
  assert.match(flagshipJs, /els\.applyError/);
  // The application submit handler must not use the step-1 error box.
  const submitBlock = flagshipJs.slice(
    flagshipJs.indexOf('els.submitApplication.addEventListener'),
    flagshipJs.indexOf('els.verifyBtn.addEventListener')
  );
  assert.ok(
    !submitBlock.includes('showBookingError('),
    'apply flow writes to the step-1 error box'
  );
  assert.match(submitBlock, /showApplyError\(/);
});

test('application success shows honest copy, not the creative-submission copy', () => {
  assert.match(flagshipJs, /Application Received/);
  assert.match(flagshipJs, /reviewed within 24–48 hours/);
  // Change Creative would dead-end: uploads reject pending_application.
  const submitBlock = flagshipJs.slice(
    flagshipJs.indexOf('els.submitApplication.addEventListener'),
    flagshipJs.indexOf('els.verifyBtn.addEventListener')
  );
  assert.match(submitBlock, /changeBtn\.style\.display = 'none'/);
});

test('the upload endpoint really does reject pending_application (the hidden button is honest)', () => {
  assert.match(bookingUpload, /\['pending_upload', 'approved', 'rejected'\]/);
});

test('openModal resets the shared status step (stale copy cannot leak across flows)', () => {
  assert.match(flagshipJs, /function resetStatusStep\(/);
  const openBlock = flagshipJs.slice(
    flagshipJs.indexOf('function openModal'),
    flagshipJs.indexOf('function discountBaseCents')
  );
  assert.match(openBlock, /resetStatusStep\(\)/);
  const resetBlock = flagshipJs.slice(
    flagshipJs.indexOf('function resetStatusStep'),
    flagshipJs.indexOf('function getCharLimits')
  );
  assert.match(resetBlock, /textContent = 'Under Review'/);
  assert.match(resetBlock, /changeBtn\.style\.display = ''/);
});

// ── Slots payload passthrough ────────────────────────────────

test('the temple slots endpoint serves getSlots verbatim (no field filtering)', () => {
  assert.match(bookingService, /slots: await getSlots\(/);
});

// ── Version-pin coherence ────────────────────────────────────

function versionsOf(file, asset) {
  const html = read(file);
  const re = new RegExp(`/account/${asset.replace('.', '\\.')}(?:\\?v=([0-9]+))?`, 'g');
  return [...html.matchAll(re)].map((m) => m[1] || null);
}

test('every account page pins the same sandbox.css version (currently v=8)', () => {
  for (const page of ACCOUNT_PAGES) {
    const versions = versionsOf(page, 'sandbox.css');
    assert.deepStrictEqual(versions, ['8'], `${page} sandbox.css pin drifted`);
  }
});

test('every account page pins the same sandbox.js version (currently v=9)', () => {
  for (const page of ACCOUNT_PAGES) {
    const versions = versionsOf(page, 'sandbox.js');
    assert.deepStrictEqual(versions, ['9'], `${page} sandbox.js pin drifted`);
  }
});

test('changed page scripts carry their bumped pins', () => {
  assert.match(read('account/index.html'), /\/account\/index\.js\?v=9/);
  assert.match(read('account/brand/index.html'), /\/account\/brand\/brand\.js\?v=8/);
});

// ── Friendly errors, loading & empty states ──────────────────

test('the API fallback error is sponsor-friendly, never a bare status code', () => {
  assert.ok(
    !sandboxJs.includes("'Request failed ('"),
    'bare "Request failed (N)" fallback is back'
  );
  assert.match(sandboxJs, /Something went wrong on our side/);
});

test('every account page ships a static loading state', () => {
  for (const page of [
    'account/index.html',
    'account/bookings/index.html',
    'account/brand/index.html',
    'account/slot/index.html',
  ]) {
    assert.match(read(page), /sb-state">Loading/, `${page} has no loading state`);
  }
});

test('empty accounts get the shared elegant state on Overview and Bookings', () => {
  assert.match(sandboxJs, /function emptyHero\(/);
  assert.match(indexJs, /S\.emptyHero\(\)/);
  assert.match(bookingsJs, /S\.emptyHero\(\)/);
  assert.match(brandJs, /No changeable sponsorship placements yet/);
});

// ── Admin Creative Review tab ────────────────────────────────

test('both review card groups render images through the shared crImage builder', () => {
  const bookingCard = leasingHtml.slice(
    leasingHtml.indexOf('function crBookingCard'),
    leasingHtml.indexOf('function crRequestCard')
  );
  const requestCard = leasingHtml.slice(
    leasingHtml.indexOf('function crRequestCard'),
    leasingHtml.indexOf('function renderCreativeReview')
  );
  assert.match(bookingCard, /crImage\(/);
  // current + staged both go through crImage
  const requestCalls = requestCard.match(/crImage\(/g) || [];
  assert.ok(requestCalls.length >= 2, 'group 2 must render both sides through crImage');
});

test('creative images preserve aspect (max constraints, never a fixed height)', () => {
  const crImageBlock = leasingHtml.slice(
    leasingHtml.indexOf('function crImage'),
    leasingHtml.indexOf('function crBookingCard')
  );
  assert.match(crImageBlock, /max-width:100%/);
  assert.match(crImageBlock, /max-height:220px/);
  assert.ok(!/[^-]height:220px/.test(crImageBlock), 'fixed height would squash the creative');
});

test('the zoom overlay is Esc-dismissable (Portal.openModal binds Escape)', () => {
  assert.match(leasingHtml, /function showImagePreview\(/);
  const previewBlock = leasingHtml.slice(
    leasingHtml.indexOf('function showImagePreview'),
    leasingHtml.indexOf('function renderPendingCreativeChanges')
  );
  assert.match(previewBlock, /Portal\.openModal\(/);
  const modalBlock = portalJs.slice(
    portalJs.indexOf('function openModal'),
    portalJs.indexOf('function openModal') + 800
  );
  assert.match(modalBlock, /keydown/);
  assert.match(modalBlock, /e\.key === 'Escape'/);
  assert.match(modalBlock, /closeModal\(\)/);
});

test('the Command page creative-review queue row binds the count and links the tab', () => {
  assert.match(commandHtml, /count: d\.pendingCreativeApprovals/);
  assert.match(commandHtml, /href: 'leasing\/\?tab=creative-review'/);
});

// ── Enterprise Sponsorship Atelier ───────────────────────────

test('the Atelier pins its upgraded CSS and JS assets', () => {
  assert.match(sponsorshipHtml, /sponsorship\.css\?v=5/);
  assert.match(sponsorshipHtml, /sponsorship\.js\?v=5/);
});

test('trade, offering, and value inputs are accessible comboboxes with listboxes', () => {
  for (const [input, list] of [
    ['industry', 'trade-suggestions'],
    ['offerings', 'offering-suggestions'],
    ['values', 'value-suggestions'],
  ]) {
    assert.match(
      sponsorshipHtml,
      new RegExp(`id="${input}"[^>]*role="combobox"[^>]*aria-controls="${list}"`)
    );
    assert.match(sponsorshipHtml, new RegExp(`id="${list}" role="listbox"`));
  }
  assert.match(sponsorshipJs, /event\.key === 'ArrowDown'/);
  assert.match(sponsorshipJs, /aria-activedescendant/);
  assert.match(sponsorshipJs, /event\.key === 'Escape'/);
});

test('the intelligence feed is live, explainable, and protected from stale responses', () => {
  assert.match(sponsorshipJs, /sponsorship\/suggestions/);
  assert.match(sponsorshipJs, /matchSequence/);
  assert.match(sponsorshipJs, /scheduleLiveMatch/);
  assert.match(sponsorshipJs, /function evidenceMarkup/);
  assert.match(sponsorshipJs, /fitScore/);
  assert.match(sponsorshipJs, /patternSeats/);
  assert.match(sponsorshipCss, /prefers-reduced-motion/);
});

test('existing placements can anchor expansion and every selected frame keeps its own creative', () => {
  assert.match(sponsorshipJs, /data-placement-expand/);
  assert.match(sponsorshipJs, /data-expand-temple/);
  assert.match(sponsorshipJs, /function expandFromTemple/);
  assert.match(sponsorshipJs, /relatedTo/);
  assert.match(sponsorshipJs, /data-clear-file/);
  assert.match(sponsorshipJs, /data-file-for/);
  assert.match(sponsorshipJs, /data-heading-for/);
});

test('account chrome separates commercial sponsorship from personal patronage', () => {
  assert.match(sandboxJs, /\['patronage', '\/account\/patronage\/', 'Patronage'\]/);
  assert.ok(!sandboxJs.includes("links.push(['bookings'"));
  assert.ok(!sandboxJs.includes("links.push(['brand'"));
  assert.match(sponsorshipHtml, /data-view="creatives"/);
  assert.match(sponsorshipHtml, /id="request-forms"/);
  assert.match(sponsorshipHtml, /account\/brand\/brand\.js\?v=8/);
  assert.match(sponsorshipJs, /AccountCreativeStudio\.mount/);
});

test('personal patronage supports durable multi-temple plans and independent plaque management', () => {
  assert.match(patronageHtml, /id="pa-discover"/);
  assert.match(patronageHtml, /id="pa-plans"/);
  assert.match(patronageHtml, /id="pa-plaques"/);
  assert.match(patronageHtml, /role="combobox"/);
  assert.match(patronageJs, /templeIds:/);
  assert.match(patronageJs, /patronage\/plans/);
  assert.match(patronageJs, /checkoutModel|sequential|Stripe/);
  assert.match(patronageJs, /data-pa-cancel-patron/);
  assert.match(patronageJs, /social_links/);
});

test('the booking-modal Atelier CTA uses the high-contrast focusable treatment', () => {
  assert.match(flagshipHtml, /class="booking-atelier-link"/);
  assert.match(flagshipCss, /\.booking-atelier-note\s*\{[^}]*color: #d7dce5/);
  assert.match(
    flagshipCss,
    /\.booking-atelier-link\s*\{[^}]*background: #f0d878[^}]*color: #171208/
  );
  assert.match(flagshipCss, /\.booking-atelier-link:focus-visible/);
});

async function run() {
  console.log('\n▸ Sponsorship UI Source Contract Tests\n');
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  ✓ ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${t.name}`);
      console.error(`    ${err.message}`);
    }
  }
  console.log(`\nSponsorship UI Contracts: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
