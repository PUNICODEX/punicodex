/**
 * Store PDP configurator — REAL-browser suite (playwright-core + local static
 * server rooted at the repo). The DOM-stub harness (tools/verify-store-configurator.js)
 * proves the state machine; this suite proves what a buyer actually sees:
 *
 *  - Colour chips change the rendered garment (src + a pixel sample of the
 *    stage changes) — the "colour clicks do nothing" regression.
 *  - The stage box NEVER changes size across colour/artwork selections.
 *  - The composite photo is only ever shown for its own garment colour
 *    (compositeColor — Black for apparel), never under a wrong-colour chip.
 *  - The live art overlay never stacks on the composite photo (overlap fix).
 *  - "As shown" products (mug/tote/print/canvas): colour picks apply the
 *    interim tint over the print proof and checkout stays artworkKey null.
 *
 * Skips cleanly (exit 0) when no Chromium/Edge binary exists (bare CI),
 * matching test/browser-e2e.test.js.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');

const CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function findBrowser() {
  for (const p of CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  // Playwright's own browser cache (developer machines).
  try {
    const cache = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
    for (const rev of fs.readdirSync(cache).sort().reverse()) {
      if (/^chromium-\d+$/.test(rev)) {
        for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']) {
          const p = path.join(cache, rev, ...rel.split('/'));
          if (fs.existsSync(p)) return p;
        }
      }
    }
  } catch {}
  return null;
}

const os = require('node:os');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

function serveStatic() {
  const server = http.createServer((req, res) => {
    let pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = path.join(ROOT, pathname);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}
const assert = require('node:assert');

let browser;
let server;
let base;

async function dismissConsent(page) {
  try {
    await page.locator('.pc-cookie__btn--decline').click({ timeout: 2000 });
  } catch {
    // Consent was already resolved or has not mounted; no modal is blocking.
  }
}

async function openStorePage(page, pathname) {
  await page.route('https://punycodex-masters.vercel.app/mockups/*', (route) => {
    const filename = path.basename(new URL(route.request().url()).pathname);
    const file = path.join(ROOT, '.masters', 'mockups', filename);
    if (fs.existsSync(file)) {
      return route.fulfill({ path: file, contentType: 'image/jpeg' });
    }
    return route.continue();
  });
  await page.goto(`${base}${pathname}`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  await page.waitForFunction(
    () => {
      const img = document.getElementById('stage-img');
      return img?.complete && img.naturalWidth > 0;
    },
    null,
    { timeout: 30000 }
  );
}

// Stage snapshot: src, rendered boxes, overlay state, and a small pixel
// signature of the stage so "same src but visibly different" is caught too.
async function snap(page) {
  return page.evaluate(async () => {
    const img = document.getElementById('stage-img');
    const stage = img.parentElement.getBoundingClientRect();
    const r = img.getBoundingClientRect();
    const overlay = document.querySelector('.cfg-art');
    const or = overlay ? overlay.getBoundingClientRect() : null;
    // Pixel signature via a FRESH Image probe: the stage img element itself
    // is permanently canvas-tainted once it loaded the cross-origin
    // composite, so drawing it always throws. Same-origin base mockups load
    // clean into a new element.
    let pixels = null;
    try {
      const url = new URL(img.currentSrc, location.href);
      if (url.origin === location.origin) {
        const probe = new Image();
        probe.src = url.href;
        await probe.decode();
        const c = document.createElement('canvas');
        c.width = 64;
        c.height = 64;
        const ctx = c.getContext('2d');
        ctx.drawImage(probe, 0, 0, 64, 64);
        const d = ctx.getImageData(0, 0, 64, 64).data;
        let h = 0;
        for (let i = 0; i < d.length; i += 409) h = (h * 31 + d[i]) >>> 0;
        pixels = h;
      }
    } catch {
      /* signature is best-effort; src/box checks carry the assertion */
    }
    return {
      src: img.currentSrc || '',
      loaded: img.complete && img.naturalWidth > 0,
      pixels,
      stageBox: [Math.round(stage.width), Math.round(stage.height)],
      imgBox: [Math.round(r.width), Math.round(r.height)],
      overlay: or
        ? {
            display: getComputedStyle(overlay).display,
            src: overlay.currentSrc || '',
            box: [Math.round(or.width), Math.round(or.height)],
            topPct: Math.round(((or.top - stage.top) / stage.height) * 1000) / 10,
            heightPct: Math.round((or.height / stage.height) * 1000) / 10,
            widthPct: Math.round((or.width / stage.width) * 1000) / 10,
            background: getComputedStyle(overlay).backgroundColor,
            aspectRatio: getComputedStyle(overlay).aspectRatio,
          }
        : null,
      tintMix: Boolean(document.querySelector('.cfg-tint-mix')),
      tintWhite: img.className.includes('cfg-tint-white'),
      activeColor: document.querySelector('#opts-color .opt.active')?.textContent || null,
      activeSize: document.querySelector('#opts-size .opt.active')?.textContent || null,
      note: document.getElementById('colour-note')?.textContent || '',
      checkout: window.storeConfigurator ? window.storeConfigurator.selection : null,
    };
  });
}

async function colourChips(page) {
  return page.$$('#cfg-mount .cfg-chip--color');
}
async function artChips(page) {
  return page.$$('#cfg-mount .cfg-chip--art');
}
async function clickAndSettle(page, el) {
  await el.click();
  await page.waitForTimeout(350); // let the new image fetch + render
}

test('tee: BLACK chip preselected at init (composite truthfulness)', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/tee/');
  await page.waitForTimeout(400);
  const s = await snap(page);
  assert.strictEqual(s.activeColor, 'Black', `expected Black active, got ${s.activeColor}`);
  assert.ok(s.src.includes('mockups'), `init should show the composite, got ${s.src}`);
  assert.ok(!s.overlay || s.overlay.display === 'none', 'no overlay over the composite');
  await page.close();
});

test('tee: every colour click visibly changes the stage, box stays constant', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/tee/');
  await page.waitForTimeout(400);
  const init = await snap(page);
  const COMPOSITE_COLOUR = 'Black'; // compositeColor in the zeus-tee payload
  const seen = new Map([[init.src, init.pixels]]);
  const chips = await colourChips(page);
  assert.ok(chips.length >= 3, 'expected several colour chips');
  const stageBoxes = new Set([JSON.stringify(init.stageBox)]);
  const imgBoxes = new Set([JSON.stringify(init.imgBox)]);
  const distinct = new Set();
  for (let i = 0; i < chips.length; i++) {
    const label = await chips[i].getAttribute('title');
    await clickAndSettle(page, chips[i]);
    const s = await snap(page);
    if (process.env.DEBUG_SNAP)
      console.log('    [snap]', label, s.src.slice(-34), 'pixels=', s.pixels, 'loaded=', s.loaded);
    assert.ok(s.loaded, `${label}: stage image not loaded (${s.src})`);
    if (label === COMPOSITE_COLOUR) {
      // The photo's own colour: the composite is the truthful product photo.
      assert.ok(s.src.includes('mockups'), `${label}: should keep the composite, got ${s.src}`);
      assert.ok(
        !s.overlay || s.overlay.display === 'none',
        `${label}: no overlay on the composite`
      );
    } else {
      assert.ok(
        !s.src.includes('mockups'),
        `${label}: should swap to the base mockup, got ${s.src}`
      );
      assert.ok(
        s.overlay && s.overlay.display !== 'none',
        `${label}: overlay print should show on the blank base`
      );
    }
    if (s.pixels != null) {
      if (seen.has(s.src))
        assert.strictEqual(s.pixels, seen.get(s.src), `${label}: same src but pixels changed`);
      else distinct.add(s.pixels);
    }
    seen.set(s.src, s.pixels);
    stageBoxes.add(JSON.stringify(s.stageBox));
    imgBoxes.add(JSON.stringify(s.imgBox));
  }
  assert.strictEqual(stageBoxes.size, 1, `stage box changed across colours: ${[...stageBoxes]}`);
  assert.strictEqual(imgBoxes.size, 1, `img box changed across colours: ${[...imgBoxes]}`);

  // Distinct base colours must be visually distinct (guards against a
  // tint-only no-op).
  assert.ok(distinct.size >= 3, `colours not visually distinct: only ${distinct.size} signatures`);
  await page.close();
});

test('tee: composite is only kept for its own colour (Black); other colours use the base mockup', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/tee/');
  await page.waitForTimeout(400);
  const chips = await colourChips(page);
  const byLabel = async (label) => {
    for (const c of chips) if ((await c.getAttribute('title')) === label) return c;
    return null;
  };
  const black = await byLabel('Black');
  const ash = await byLabel('Ash');
  await clickAndSettle(page, ash);
  let s = await snap(page);
  assert.ok(s.src.includes('tee--ash'), `Ash should use the ash base, got ${s.src}`);
  assert.ok(
    s.overlay && s.overlay.display !== 'none',
    'overlay print should show on the blank base'
  );
  await clickAndSettle(page, black);
  s = await snap(page);
  assert.ok(
    s.src.includes('mockups'),
    `Black (composite colour) should restore the photo, got ${s.src}`
  );
  assert.ok(!s.overlay || s.overlay.display === 'none', 'no overlay over the composite');
  await page.close();
});

test('tee: artwork pick swaps the print, never overlaps the composite', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/tee/');
  await page.waitForTimeout(400);
  const arts = await artChips(page);
  assert.ok(arts.length >= 2, 'expected artwork chips');
  // On a NON-composite colour every artwork (including the baked one) must
  // leave the composite — the overlay never stacks on the photo.
  const chips = await colourChips(page);
  let ash = null;
  for (const c of chips) if ((await c.getAttribute('title')) === 'Ash') ash = c;
  await clickAndSettle(page, ash);
  for (const art of arts) {
    const label = await art.getAttribute('title');
    await clickAndSettle(page, art);
    const s = await snap(page);
    assert.ok(
      !s.src.includes('mockups'),
      `${label}: composite must be replaced, not overlaid (src=${s.src})`
    );
    assert.ok(
      s.overlay && s.overlay.display !== 'none',
      `${label}: overlay should print on the base`
    );
    assert.ok(
      s.checkout && typeof s.checkout.artworkKey === 'string',
      `${label}: checkout carries the art`
    );
  }
  await page.close();
});

test('mug: "As shown" default; colour/art flows keep checkout honest', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/mug/');
  await page.waitForTimeout(400);
  let s = await snap(page);
  assert.ok(s.src.includes('mockups'), 'mug init shows the composite');
  assert.ok(
    s.checkout && s.checkout.artworkKey === null,
    'init selection is the default print file'
  );
  const arts = await artChips(page);
  const labels = [];
  for (const a of arts) labels.push(await a.getAttribute('title'));
  assert.ok(labels.includes('As shown'), `expected an "As shown" chip, got ${labels}`);
  const logomark = arts[labels.indexOf('Logomark')];
  await clickAndSettle(page, logomark);
  s = await snap(page);
  assert.ok(!s.src.includes('mockups'), `logomark must swap off the composite (src=${s.src})`);
  assert.strictEqual(s.checkout.artworkKey, 'logomark');
  await page.close();
});

test('tote: "As shown" + colour pick gives visible tint feedback; exact preview after art pick', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/tote/');
  await page.waitForTimeout(400);
  const chips = await colourChips(page);
  assert.ok(chips.length >= 2, 'tote should have colour chips');
  const camel = async () => {
    for (const c of chips) if ((await c.getAttribute('title')) === 'Camel') return c;
  };
  await clickAndSettle(page, await camel());
  let s = await snap(page);
  assert.ok(s.src.includes('mockups'), 'tote "As shown" keeps the print proof');
  assert.ok(s.tintMix, 'Camel should apply the multiply tint over the proof');
  assert.strictEqual(s.checkout.artworkKey, null, 'tint does not change what is bought');
  const arts = await artChips(page);
  const labels = [];
  for (const a of arts) labels.push(await a.getAttribute('title'));
  const mascot = arts[labels.indexOf('Mascot')];
  await clickAndSettle(page, mascot);
  s = await snap(page);
  assert.ok(!s.src.includes('mockups'), `mascot must swap to the exact base (src=${s.src})`);
  assert.ok(!s.tintMix && !s.tintWhite, 'tints stripped once a real art is picked');
  assert.strictEqual(s.checkout.artworkKey, 'mascot');
  await page.close();
});

test('mobile viewport: stage box constant across colour picks', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await openStorePage(page, '/store/merch/zeus/tee/');
  await page.waitForTimeout(400);
  const init = await snap(page);
  const boxes = new Set([JSON.stringify(init.stageBox)]);
  const chips = await colourChips(page);
  for (let i = 1; i < Math.min(chips.length, 4); i++) {
    await clickAndSettle(page, chips[i]);
    const s = await snap(page);
    assert.ok(s.loaded, `chip ${i} image not loaded`);
    boxes.add(JSON.stringify(s.stageBox));
  }
  assert.strictEqual(boxes.size, 1, `mobile stage box changed: ${[...boxes]}`);
  await page.close();
});

test('art directory: All Art survives an empty Creatives API and every pill remains populated', async () => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', (err) => {
    // The static harness has no service-worker scope; that browser noise is
    // unrelated to the art directory's own script health.
    if (!err.message.includes('Failed to update a ServiceWorker')) errors.push(err.message);
  });
  await page.route('**/api/v1/creatives/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { assets: [] } }),
    })
  );
  await page.goto(`${base}/store/art/`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  const staticCount = await page
    .locator('#art-static-data')
    .evaluate((el) => JSON.parse(el.textContent).length);
  assert.ok(staticCount > 100, `expected the static collection, got ${staticCount}`);
  await page.waitForFunction(
    (count) => document.querySelectorAll('#art-grid .art-card').length === count,
    staticCount
  );
  assert.ok(await page.locator('#art-empty').isHidden(), 'All Art falsely shows its empty state');
  assert.ok((await page.locator('#art-grid [data-kind="gallery"]').count()) > 0);
  assert.ok((await page.locator('#art-grid [data-kind="commons"]').count()) > 0);

  await page.locator('[data-cat="commons"]').click();
  assert.ok(await page.locator('#art-commons').isVisible());
  assert.ok(await page.locator('#art-directory').isHidden());
  assert.ok((await page.locator('#art-commons .art-card').count()) > 0);
  await page.locator('[data-cat="galleries"]').click();
  assert.ok(await page.locator('#art-galleries').isVisible());
  assert.ok((await page.locator('#art-galleries .art-card').count()) > 0);
  await page
    .locator('[data-cat="all"]')
    .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.locator('[data-cat="all"]').click();
  assert.strictEqual(await page.locator('#art-grid .art-card').count(), staticCount);
  assert.deepStrictEqual(errors, [], `art directory browser errors: ${errors.join('; ')}`);
  await page.close();
});

test('art directory: Creatives merge into All Art without leaking into the Creatives-only view', async () => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const creative = {
    id: 'browser-contract-work',
    kind: 'gallery',
    href: 'https://invalid.example/spoofed-static-destination',
    meta: 'Spoofed static metadata',
    title: 'Browser Contract Work',
    description: 'A university test artwork',
    department: 'Greek',
    creatorName: 'Test Creator',
    tags: ['mythology'],
    priceCents: 1200,
    createdAt: '2026-11-01T00:00:00.000Z',
    thumbnailUrl: '/assets/brand/02-favicons/favicon.svg',
  };
  await page.route('**/api/v1/creatives/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { assets: [creative] } }),
    })
  );
  await page.goto(`${base}/store/art/`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  const staticCount = await page
    .locator('#art-static-data')
    .evaluate((el) => JSON.parse(el.textContent).length);
  await page.waitForFunction(
    (count) => document.querySelectorAll('#art-grid .art-card').length === count,
    staticCount + 1
  );
  assert.strictEqual(await page.locator('#art-grid .art-card').count(), staticCount + 1);
  assert.strictEqual(await page.locator('#art-grid h3:text("Browser Contract Work")').count(), 1);
  assert.strictEqual(
    await page.locator('#art-grid a[href="/creatives/?asset=browser-contract-work"]').count(),
    1,
    'API records must not override their Creative destination with static-card fields'
  );
  assert.strictEqual(await page.locator('#art-grid a[href*="invalid.example"]').count(), 0);
  await page.locator('[data-cat="creatives"]').click();
  assert.strictEqual(await page.locator('#art-grid2 .art-card').count(), 1);
  assert.strictEqual(await page.locator('#art-grid2 h3').textContent(), 'Browser Contract Work');
  assert.strictEqual(await page.locator('#art-grid2 .price').textContent(), '$12.00');
  await page.close();
});

test('product breadcrumbs clear the fixed temple chrome on desktop and mobile', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${base}/store/merch/aer/cap/`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    const geometry = await page.evaluate(() => {
      const crumbs = document.querySelector('.crumbs').getBoundingClientRect();
      const chromeBottom = Math.max(
        ...[...document.querySelectorAll('.global-strip, .main-nav')].map(
          (node) => node.getBoundingClientRect().bottom
        )
      );
      return {
        crumbTop: crumbs.top,
        chromeBottom,
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: innerWidth,
      };
    });
    assert.ok(
      geometry.crumbTop >= geometry.chromeBottom + 8,
      `${width}px breadcrumb ${geometry.crumbTop} must clear chrome ${geometry.chromeBottom}`
    );
    assert.ok(geometry.documentWidth <= width + 1, `${width}px product page overflows`);
  }
  await page.close();
});

test('checkout failures preserve the product selection and expose an accessible error', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.route('**/api/store/checkout/', async (route) => {
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Checkout is temporarily unavailable. Please try again.' }),
    });
  });
  await page.goto(`${base}/store/merch/aer/cap/`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  await page.locator('#buy').click();
  await page.locator('#buy-error').waitFor({ state: 'visible' });
  assert.strictEqual(await page.locator('#buy').isEnabled(), true);
  assert.match(await page.locator('#buy').innerText(), /^Buy — printed for you$/i);
  assert.match(await page.locator('#buy-error').innerText(), /temporarily unavailable/);
  assert.match(await page.locator('#buy-error').innerText(), /no payment has been taken/);
  assert.ok(page.url().includes('/store/merch/aer/cap/'));
  await page.close();
});

test('temple art room: pills, deep links, canonical swap, and global temple chrome work in a browser', async () => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  await page.goto(`${base}/sites/athena/art/`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  assert.strictEqual(await page.locator('.global-strip').count(), 1);
  assert.strictEqual(await page.locator('.site-footer').count(), 1);
  assert.strictEqual(await page.locator('.temple-breadcrumb').count(), 1);
  assert.ok(await page.locator('#art-grid-all').isVisible());
  assert.ok((await page.locator('#art-grid-all .art-card').count()) > 0);

  await page.locator('[data-cat="temple"]').click();
  assert.ok(await page.locator('#art-grid-temple').isVisible());
  assert.ok((await page.locator('#art-grid-temple .art-card').count()) > 0);
  assert.ok(page.url().includes('?view=temple'));
  assert.ok((await page.locator('#art-canonical').getAttribute('href')).includes('?view=temple'));
  assert.ok((await page.locator('#art-og-url').getAttribute('content')).includes('?view=temple'));

  await page.goto(`${base}/sites/athena/art/?view=creatives`, {
    waitUntil: 'domcontentloaded',
  });
  assert.ok(await page.locator('#art-grid-creatives').isVisible());
  assert.ok(
    (await page.locator('#art-canonical').getAttribute('href')).includes('?view=creatives')
  );
  await page.close();
});

test('canvas: framed preview follows the selected size (square vs tall)', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/canvas/');
  await page.waitForTimeout(400);
  let s = await snap(page);
  assert.ok(s.src.includes('mockups'), 'canvas init shows the fleet composite');
  const arts = await artChips(page);
  const labels = [];
  for (const a of arts) labels.push(await a.getAttribute('title'));
  assert.ok(labels.includes('As shown'), `expected an "As shown" chip, got ${labels}`);
  const mascot = arts[labels.indexOf('Mascot')];
  await clickAndSettle(page, mascot);
  s = await snap(page);
  assert.ok(!s.src.includes('mockups'), `mascot must swap to the blank base (src=${s.src})`);
  assert.ok(s.overlay && s.overlay.display !== 'none', 'framed overlay visible');
  assert.ok(
    s.overlay.background && s.overlay.background !== 'rgba(0, 0, 0, 0)',
    'frame carries the white matte background'
  );
  // Overlay geometry = the frame: aspect-ratio style present, centered on the
  // canvas face (topPct within the face band, not hugging the stage top).
  assert.ok(s.overlay.aspectRatio && s.overlay.aspectRatio !== 'auto', 'frame aspect-ratio set');
  assert.ok(s.overlay.topPct > 5 && s.overlay.topPct < 60, `frame top ${s.overlay.topPct}% off`);

  // Size options must reshape the frame: click through every size and require
  // at least two distinct frame geometries (a square 10″×10″ vs a tall
  // 12″×36″ must not render identically — the "sizes do nothing" bug).
  const sizes = await page.$$('#opts-size .opt');
  assert.ok(sizes.length >= 2, 'canvas should expose size options');
  const geometries = new Set();
  for (const b of sizes) {
    await clickAndSettle(page, b);
    s = await snap(page);
    assert.ok(s.overlay && s.overlay.display !== 'none', 'frame survives size change');
    geometries.add(`${s.overlay.widthPct}x${s.overlay.heightPct}`);
  }
  assert.ok(
    geometries.size >= 2,
    `all ${sizes.length} canvas sizes rendered the same frame: ${[...geometries]}`
  );
  await page.close();
});

test('deep links: ?art= preselects and selections sync back into the URL', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/tee/?art=logomark&color=White');
  await page.waitForTimeout(400);
  let s = await snap(page);
  assert.strictEqual(s.checkout.artworkKey, 'logomark', '?art=logomark preselected');
  assert.strictEqual(s.activeColor, 'White', '?color=White preselected');
  assert.ok(page.url().includes('art=logomark'), 'art param survives init');
  const arts = await artChips(page);
  const labels = [];
  for (const a of arts) labels.push(await a.getAttribute('title'));
  await clickAndSettle(page, arts[labels.indexOf('Mascot')]);
  s = await snap(page);
  assert.strictEqual(s.checkout.artworkKey, 'mascot');
  assert.ok(page.url().includes('art=mascot'), 'URL tracks the new artwork pick');
  await page.close();
});

test('cap: embroidery zone matches across colourways (no position jump)', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await openStorePage(page, '/store/merch/zeus/cap/');
  await page.waitForTimeout(400);
  const chips = await colourChips(page);
  assert.ok(chips.length >= 2, 'cap should have colour chips');
  const byLabel = async (label) => {
    for (const c of chips) if ((await c.getAttribute('title')) === label) return c;
    return null;
  };
  const white = await byLabel('White');
  assert.ok(white, 'expected a White cap chip');
  await clickAndSettle(page, white);
  const s = await snap(page);
  assert.ok(s.overlay && s.overlay.display !== 'none', 'white cap overlays the mark');
  // The fleet-measured embroidery centre sits at cy ≈ 45.5% of the stage; the
  // pre-calibration zone (cy 37) made the mark visibly jump between the
  // black composite photo and every other colourway.
  assert.ok(
    s.overlay.topPct > 32 && s.overlay.topPct < 55,
    `cap overlay top ${s.overlay.topPct}% — outside the calibrated embroidery band`
  );
  assert.ok(
    s.overlay.heightPct > 8 && s.overlay.heightPct < 30,
    `cap overlay height ${s.overlay.heightPct}% implausible for embroidery`
  );
  await page.close();
});

async function run() {
  const executablePath = findBrowser();
  if (!executablePath) {
    console.log('  ⊘ no Chromium/Edge binary found — skipping browser suite');
    return;
  }
  server = await serveStatic();
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath, headless: true });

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
      console.error(
        `    ${String(err.message || err)
          .split('\n')
          .slice(0, 20)
          .join('\n    ')}`
      );
    }
  }
  await browser.close();
  server.close();
  console.log(`\nStore Configurator Browser: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
