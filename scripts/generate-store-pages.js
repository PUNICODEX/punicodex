#!/usr/bin/env node
/**
 * PuniCodex — Reliquary store page generator.
 *
 * Builds the three-tier static store from store/products.json:
 *   store/index.html                  — collections grid (one card per temple)
 *   store/{templeId}/index.html       — collection page (all pieces of a temple)
 *   store/{templeId}/{kind}/index.html — product page (variant/colour selection)
 *
 * Card imagery prefers Printful mockups (products.json `mockupImage`) and
 * falls back to the temple mascot while the mockup batch is in flight.
 * Idempotent: rewrites are byte-stable when inputs are unchanged.
 */
const fs = require('node:fs');
const path = require('node:path');
const { imageSize } = require('image-size');
const { writeFileWithRetry } = require('./write-file-retry.js');
const PINS = require('./asset-pins.js');

const ROOT = path.join(__dirname, '..');
const CATALOG = require(path.join(ROOT, 'store', 'products.json'));
const { ARCHETYPES } = require(path.join(ROOT, 'js', 'archetypes-v2.js'));
const { PLACEMENTS: KIND_PLACEMENTS } = require(path.join(ROOT, 'scripts', 'generate-pod-products.js'));
const LORE = require(path.join(ROOT, 'scripts', 'lore-catalog.json'));
// Canonical original-script resolution — the archetype `greek` field holds the
// legacy "—" placeholder for most non-Greek entries; never render it raw.
const { LEXICON } = require(path.join(ROOT, 'type', 'js', 'lexicon.js'));
const { getOriginalScript } = require(path.join(ROOT, 'type', 'js', 'original-scripts.js'));
const LEXICON_BY_ID = new Map(LEXICON.map((e) => [e.id, e]));
// Canonical chrome builders — never fork the nav/menu/footer item lists.
const { fullNavHtml } = require('./sync-desktop-nav.js');
const { menuForPage } = require('./sync-mobile-menu.js');
const { templeTabNavHtml } = require('./lib/temple-tab-nav.js');
const { footerHtml } = require('./sync-footer.js');
// Single source for bare-label color detection (historic COLOR_WORDS set),
// shared with the products.json colors derivation in generate-pod-products.js.
const { COLOR_WORDS } = require('./printful-color-table.js');

const KIND_ORDER = [
  'tee',
  'hoodie',
  'crewneck',
  'print',
  'canvas',
  'sticker',
  'pin',
  'mug',
  'tumbler',
  'tote',
  'phonecase',
  'cap',
  'notebook',
];

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const money = (n) => `$${Number(n).toFixed(2)}`;

const SITE_ORIGIN = 'https://punicodex.com';
const MASTERS_ORIGIN = 'https://punycodex-masters.vercel.app';
const DEFAULT_OG_IMAGE = `${SITE_ORIGIN}/assets/brand/05-social/punicodex-og-image-1200x630.png`;

// Phase B Reliquary restructure: /store/ is the department entrance; the
// print-on-demand merch tree lives under /store/merch/. Legacy /store/{id}/*
// URLs 301 to the merch form (middleware.js STORE_LEGACY_IDS).
const MERCH = '/store/merch';

// Schema.org and OG image URLs must be absolute; card imagery may be
// root-relative.
const absUrl = (src) => new URL(src, `${SITE_ORIGIN}/`).href;

// Intrinsic dims for stage/OG imagery. The mockup batch is uniformly
// 1000×1000 (measured across all 3,531 .masters/mockups files, which are not
// committed); committed local assets are measured at build time so a
// re-rendered master can never skew the baked ratio.
function imageDims(src) {
  if (src.startsWith(`${MASTERS_ORIGIN}/mockups/`)) return [1000, 1000];
  try {
    const d = imageSize(fs.readFileSync(path.join(ROOT, src.replace(/^\//, ''))));
    return [d.width, d.height];
  } catch {
    return [1024, 1536]; // mascot master standard
  }
}

// Meta descriptions stay inside SERP limits; clamp at a word boundary.
function clampDescription(s, max = 155) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const at = cut.lastIndexOf(' ');
  return `${at > 0 ? cut.slice(0, at) : cut}…`;
}

// The visible breadcrumbs get a matching BreadcrumbList (absolute URLs);
// emitted after the page's primary JSON-LD block.
function breadcrumbScript(items) {
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map(([name, url], i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name,
      item: url,
    })),
  };
  return `<script type="application/ld+json">${JSON.stringify(ld)}</script>`;
}

function collections() {
  const byTemple = new Map();
  for (const p of CATALOG.products) {
    const key = p.temple || 'punicodex';
    if (!byTemple.has(key)) byTemple.set(key, []);
    byTemple.get(key).push(p);
  }
  return byTemple;
}

function templeMeta(id) {
  if (id === 'punicodex') {
    return {
      id,
      name: 'PuniCodex',
      tagline: 'The House Collection · Wordmark, Emblem & Glyph',
      pantheon: 'House',
      mascotPath: '/assets/brand/01-logos/punicodex-emblem-gold.webp',
      url: '/',
    };
  }
  const a = ARCHETYPES.find((x) => x.id === id);
  const lore = LORE[id];
  const script = getOriginalScript(LEXICON_BY_ID.get(id));
  return {
    id,
    name: a ? a.name : id,
    tagline: a ? a.tagline : '',
    pantheon: a ? a.pantheon : '',
    greek: script || '',
    mascotPath: a ? a.mascotPath : '',
    url: `/${id}/`,
    rentalTier: a ? a.rentalTier : null,
    colors: a ? a.colors : null,
    meditation: lore ? lore.extendedMeditation : null,
  };
}

// Composite mockups (.masters/mockups, served from the masters deployment)
// only exist for the fleet recorded in store/mockup-fleet.json (committed by
// scripts/audit-mockup-fleet.js). Referencing a mockupImage outside the fleet
// guarantees a 404 on the PDP — the universal overlay composes the art on
// the blank-garment base instead, which never 404s.
function loadMockupFleet() {
  try {
    const map = JSON.parse(fs.readFileSync(path.join(ROOT, 'store', 'mockup-fleet.json'), 'utf8'));
    return new Set(Object.keys(map).filter((id) => map[id] === true));
  } catch {
    return new Set();
  }
}
const MOCKUP_FLEET = loadMockupFleet();

function cardImage(p, meta) {
  const composite = p.mockupImage && MOCKUP_FLEET.has(p.id) ? p.mockupImage : null;
  // Cards must read as PRODUCT photos: fleet composite, else the blank
  // garment base (same visual language as the PDP stage), never flat art.
  return composite || p.baseMockup || meta.mascotPath || p.image;
}

/** PDP stage: fleet composite, else the blank-garment base (overlay-ready). */
function stageImage(p, meta) {
  if (p.mockupImage && MOCKUP_FLEET.has(p.id)) return p.mockupImage;
  if (p.baseMockup) return p.baseMockup;
  return cardImage(p, meta);
}

/**
 * Default artwork + geometry for a product — the art a buyer sees first.
 * Build-time card compositing uses the same numbers as the PDP overlay so
 * the grid and the product page never disagree about where the print sits.
 */
function defaultArtFor(p) {
  const placements = p.design?.placements;
  if (!placements || !placements.length) return null;
  const key = placements[0].asset;
  const arts = p.artworks || [];
  const art = arts.find((a) => a.key === key) || arts[0];
  if (!art) return null;
  return { src: art.src, placement: art.placement || p.placement || null };
}

/**
 * Collection-card art overlay. A card must read as a PRODUCT photo with the
 * temple's own print on the garment — a grid of blank bases is the
 * 2026-10-27 regression this exists for. Emitted only when the card image
 * is a blank garment base; fleet composites already carry the print.
 */
/**
 * First committed artwork across a temple's whole product line — the
 * collection-level fallback when a single product's own art is all
 * composite sheets (the House sticker carries only its print sheet; the
 * brand emblem lives on its sibling products).
 */
function committedArtwork(candidates) {
  for (const p of candidates || []) {
    const arts = (p.artworks || []).filter(
      (a) =>
        a.src &&
        !/_comp-/.test(a.src) &&
        fs.existsSync(path.join(ROOT, a.src.replace(/^\//, '')))
    );
    const pick = arts.find((a) => a.key === 'mascot') || arts[0];
    if (pick) return { src: pick.src, placement: pick.placement || p.placement || null };
  }
  return null;
}

function cardArtOverlay(p, templeId, lineProducts) {
  if (p.mockupImage && MOCKUP_FLEET.has(p.id)) return '';
  let art = defaultArtFor(p);
  if (!art) return '';
  // Composite print sheets (.+_comp-*.png) are gitignored build artifacts:
  // served live via the masters proxy (see vercel.json) but absent from a
  // fresh checkout, so committed CARD markup must not reference them — the
  // 27f5bd5d CI failure (1,085 dead local links). Cards fall back to the
  // temple's committed mascot art; the PDP keeps the composite (its
  // cfg-data reference lives in JSON, not a link-checked src attribute).
  if (/_comp-[a-z]+\.png$/.test(art.src)) {
    if (!templeId) return '';
    // Any committed artwork will do — prefer the temple mascot, else the
    // first non-composite art whose file actually exists on disk (the
    // House line carries brand logos, not temple mascots; adb5b591 shipped
    // a /sites/punicodex/assets/punicodex_mascot.webp that has never
    // existed). Existence is checked because the Link Checker runs against
    // a fresh checkout — the generator must never emit a reference the
    // checkout cannot satisfy.
    const committed = (p.artworks || []).filter(
      (a) =>
        a.src &&
        !/_comp-/.test(a.src) &&
        fs.existsSync(path.join(ROOT, a.src.replace(/^\//, '')))
    );
    const pick = committed.find((a) => a.key === 'mascot') || committed[0];
    if (pick) art = { src: pick.src, placement: pick.placement || p.placement || null };
    else art = committedArtwork(lineProducts) || art;
    if (/_comp-[a-z]+\.png$/.test(art.src)) return '';
  }
  if (!art || !art.placement) return '';
  const { widthPct, topPct, leftPct } = art.placement;
  const left = leftPct == null ? 50 : leftPct;
  // Inline geometry: the stylesheet's `.card img{width:100%;height:100%}`
  // must not squash the art — inline width/height win, keeping the art's
  // own aspect ratio over the garment photo.
  return `<img class="card-art" src="${esc(art.src)}" alt="" aria-hidden="true" loading="lazy" style="position:absolute;z-index:2;width:${widthPct}%;top:${topPct}%;left:${left}%;transform:translateX(-50%);height:auto;pointer-events:none">`;
}

// Masters-host JPEG/PNG imagery ships with a webp sibling; emit the enriched
// <picture> form so a regeneration never strips it (the 2026-08 idempotency
// failure: a rewritten store page silently lost its webp <source>).
function imgTag(src, alt) {
  const webp = /\.(jpe?g|png)$/i.test(src) ? src.replace(/\.(jpe?g|png)$/i, '.webp') : null;
  const inner = `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy">`;
  return webp ? `<picture><source srcset="${esc(webp)}" type="image/webp">${inner}</picture>` : inner;
}

function priceRange(products) {
  const prices = products.map((p) => p.price);
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? money(lo) : `${money(lo)} – ${money(hi)}`;
}

function kindLabel(kind) {
  return {
    tee: 'Temple Tee',
    hoodie: 'Hoodie',
    crewneck: 'Crewneck',
    print: 'Art Print',
    canvas: 'Canvas',
    sticker: 'Sticker Set',
    pin: 'Pin Button · Set of 5',
    mug: 'Mug',
    tumbler: 'Tumbler',
    tote: 'Tote',
    phonecase: 'Phone Case',
    cap: 'Cap',
    notebook: 'Notebook',
  }[kind] || kind;
}

// Split a Printful variant label into colour/size dimensions.
function parseVariants(product) {
  const labels = Object.keys(product.printfulVariants || {});
  const colors = new Set();
  const sizes = new Set();
  for (const label of labels) {
    if (label.includes(' / ')) {
      const [c, s] = label.split(' / ');
      colors.add(c);
      sizes.add(s);
    } else if (COLOR_WORDS.has(label.toLowerCase())) {
      colors.add(label);
    } else {
      sizes.add(label);
    }
  }
  if (sizes.size === 0) sizes.add('One size');
  if (colors.size === 0 && labels.some((l) => !l.includes(' / ') && !sizes.has(l))) {
    // Single-token labels that are all sizes (e.g. S/M/L) — no colour dimension.
  }
  const hasColorDimension = labels.some((l) => l.includes(' / '));
  const SIZE_RANK = { XS: 0, S: 1, M: 2, L: 3, XL: 4, '2XL': 5, '3XL': 6, '4XL': 7, '5XL': 8, 'One size': 99 };
  const sizeList = [...sizes].sort((a, b) => {
    const ra = SIZE_RANK[a] ?? 50;
    const rb = SIZE_RANK[b] ?? 50;
    return ra !== rb ? ra - rb : String(a).localeCompare(String(b), 'en', { numeric: true });
  });
  return {
    labels,
    colors: [...colors].sort(),
    sizes: sizeList,
    hasColorDimension,
    labelFor: (color, size) => {
      if (color && labels.includes(`${color} / ${size}`)) return `${color} / ${size}`;
      if (color && labels.includes(color)) return color;
      if (labels.includes(size)) return size;
      return labels[0];
    },
  };
}

const BASE_CSS = `
:root{--obsidian:#0A0A0C;--gold:#D4AF37;--gold-bright:#F0D878;--ink:#E8E4DC;--dim:#9a948a;--line:rgba(212,175,55,.18);--card:#121216}
*{margin:0;padding:0;box-sizing:border-box}
body{background:var(--obsidian);color:var(--ink);font-family:'Spectral',Georgia,serif;line-height:1.6;padding-top:calc(var(--global-strip-height,54px) + var(--nav-height,110px) + 1rem)}
h1,h2,h3,.display{font-family:'Cinzel',serif;color:var(--gold)}
a{color:var(--gold);text-decoration:none}
a:hover{color:var(--gold-bright)}
.wrap{max-width:1200px;margin:0 auto;padding:0 1.25rem}
.crumbs{font-size:.78rem;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);padding:1.25rem 1.25rem 0}
.crumbs a{color:var(--dim)}
.crumbs a:hover{color:var(--gold)}
.hero{display:grid;grid-template-columns:280px 1fr;gap:2.5rem;align-items:center;padding:2.5rem 0;border-bottom:1px solid var(--line)}
.hero img{width:100%;border-radius:14px;border:1px solid var(--line);background:#0e0e12}
.hero h1{font-size:2.2rem;margin:.2rem 0 .4rem}
.hero .tag{color:var(--dim);font-size:1.02rem;max-width:56ch}
.pill{display:inline-block;font-size:.68rem;letter-spacing:.12em;text-transform:uppercase;border:1px solid var(--line);border-radius:999px;padding:.22rem .7rem;color:var(--gold);margin-right:.4rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:1.25rem;padding:2rem 0 4rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;transition:transform .25s ease,border-color .25s ease;display:block;color:var(--ink)}
.card:hover{transform:translateY(-4px);border-color:var(--gold);color:var(--ink)}
.card .imgbox{aspect-ratio:1;background:#0c0c10;overflow:hidden}
.card img{width:100%;height:100%;object-fit:cover;display:block}
.card .body{padding:.85rem .95rem 1rem}
.card h3{font-size:.98rem;color:var(--ink);font-family:'Spectral',Georgia,serif;margin:0 0 .15rem}
.card .sub{font-size:.74rem;color:var(--dim);letter-spacing:.06em;text-transform:uppercase}
.card .price{color:var(--gold);font-family:'Cinzel',serif;margin-top:.35rem;font-size:1.02rem}
.filters{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;padding:1.5rem 0 .5rem}
.filters input{background:#0e0e12;border:1px solid var(--line);border-radius:8px;color:var(--ink);padding:.55rem .9rem;font-size:.9rem;min-width:220px;font-family:inherit}
.fpill{border:1px solid var(--line);background:none;color:var(--dim);border-radius:999px;padding:.35rem .9rem;font-size:.78rem;letter-spacing:.06em;cursor:pointer;font-family:inherit}
.fpill.active,.fpill:hover{color:var(--gold);border-color:var(--gold)}
.pdp{display:grid;grid-template-columns:minmax(0,520px) 1fr;gap:3rem;padding:2.5rem 0 4rem}
.pdp .stage{border:1px solid var(--line);border-radius:16px;overflow:hidden;background:#0c0c10}
.pdp .stage img{width:100%;display:block}
.pdp h1{font-size:1.9rem;margin:.2rem 0 .5rem}
.pdp .price{font-family:'Cinzel',serif;font-size:1.6rem;color:var(--gold);margin:.4rem 0 1rem}
.opt-group{margin:1.2rem 0}
.opt-group .lbl{font-size:.72rem;letter-spacing:.14em;text-transform:uppercase;color:var(--dim);margin-bottom:.45rem}
.opts{display:flex;flex-wrap:wrap;gap:.45rem}
.opt{border:1px solid var(--line);background:none;color:var(--ink);border-radius:8px;padding:.45rem .85rem;font-size:.85rem;cursor:pointer;font-family:inherit}
.opt.active{border-color:var(--gold);color:var(--gold);background:rgba(212,175,55,.08)}
.opt:hover{border-color:var(--gold)}
.qty{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.qty button{background:none;border:none;color:var(--gold);width:2.4rem;height:2.4rem;font-size:1.2rem;cursor:pointer}
.qty span{min-width:2.2rem;text-align:center}
.buy{display:block;width:100%;margin-top:1.6rem;background:var(--gold);color:#0a0a0c;border:none;border-radius:10px;padding:1rem;font-family:'Cinzel',serif;font-size:1rem;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;font-weight:700}
.buy:hover{background:var(--gold-bright)}
.buy:disabled{opacity:.6;cursor:wait}
.story{margin-top:1.8rem;border-top:1px solid var(--line);padding-top:1.2rem}
.story h3{font-size:.95rem;margin-bottom:.5rem}
.story li{color:var(--dim);font-size:.92rem;margin:.25rem 0;list-style:none}
.story li::before{content:'◆ ';color:var(--gold);font-size:.6rem;vertical-align:middle}
.section-head{padding:2.2rem 0 1rem;border-bottom:1px solid var(--line)}
.section-head h2{font-size:1.45rem;margin-bottom:.3rem}
.section-head p{color:var(--dim);max-width:64ch;font-size:.95rem}
.group-head{display:flex;align-items:baseline;gap:.7rem;padding:1.7rem 0 .1rem}
.group-head h3{font-size:1.02rem}
.group-head .count{color:var(--dim);font-size:.74rem;letter-spacing:.1em;text-transform:uppercase}
.grid--group{padding:.9rem 0 0}
.creator-editions{padding:2.5rem 0 1.5rem}
.ce-empty{border:1px dashed var(--line);border-radius:12px;padding:1.6rem;color:var(--dim);text-align:center;font-size:.92rem;line-height:1.8}
.ce-by{font-size:.74rem;color:var(--dim);letter-spacing:.06em;text-transform:uppercase;margin-top:.2rem}
@media(max-width:820px){
  .hero{grid-template-columns:1fr;text-align:center}
  .hero img{max-width:260px;margin:0 auto}
  .pdp{grid-template-columns:1fr;gap:1.5rem}
  .grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}
}
`;

const MOBILE_SAFE_CSS = `
@media(max-width:820px){
  .nav-inner{padding-left:max(1.25rem,env(safe-area-inset-left));padding-right:max(1.25rem,env(safe-area-inset-right))}
  .store-hero h1,.art-hero h1{font-size:clamp(1.65rem,7vw,2.6rem);overflow-wrap:anywhere}
  .dept-grid{grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))}
}
`;

function head({
  title,
  description,
  path: pagePath,
  css = '',
  collaborators = false,
  type = 'website',
  image = null,
  imageWidth = 0,
  imageHeight = 0,
  templeId = null,
  templeActive = 'store',
}) {
  const pageUrl = `${SITE_ORIGIN}${pagePath}`;
  const templeCss = templeId
    ? fs.readFileSync(path.join(ROOT, 'sites', templeId, 'styles.css'), 'utf8').replace(/\r\n/g, '\n')
    : '';
  const templeCssPin = templeId
    ? require('node:crypto').createHash('md5').update(templeCss).digest('hex').slice(0, 10)
    : '';
  const ogImage = image || DEFAULT_OG_IMAGE;
  const ogW = image ? imageWidth : 1200;
  const ogH = image ? imageHeight : 630;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<!-- PUNICODEX-ANALYTICS-START -->
<script src="/js/analytics-beacon.js?v=1" defer></script>
<!-- PUNICODEX-ANALYTICS-END -->
${
  collaborators
    ? `
<!-- PUNICODEX-UNIVERSITY-COLLABORATORS-HEAD-START -->
<link rel="stylesheet" href="/css/university-collaborators.css?v=3" media="print" onload="this.media='all'">
<noscript><link rel="stylesheet" href="/css/university-collaborators.css?v=3"></noscript>
<script src="/js/university-collaborators.js?v=3" defer></script>
<!-- PUNICODEX-UNIVERSITY-COLLABORATORS-HEAD-END -->

`
    : ''
}
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="google" content="notranslate">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${pageUrl}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="PUNICODEX">
<meta property="og:image" content="${esc(ogImage)}">
<meta property="og:image:width" content="${ogW}">
<meta property="og:image:height" content="${ogH}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(ogImage)}">
<link rel="preconnect" href="${MASTERS_ORIGIN}">
<link rel="icon" type="image/svg+xml" href="/assets/brand/02-favicons/favicon.svg">
<link rel="icon" href="/assets/brand/02-favicons/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/assets/brand/02-favicons/apple-touch-icon.png">
<link rel="mask-icon" href="/assets/brand/02-favicons/mask-icon.svg" color="#D4AF37">
<link rel="manifest" href="/assets/brand/06-code/site.webmanifest">
<link rel="stylesheet" href="/assets/fonts/fonts.css?v=1">
<link rel="preload" href="/assets/fonts/cormorant-garamond-400-normal-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/montserrat-300-normal-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/css/main.css?v=perf40">
<link rel="stylesheet" href="${PINS.NAV_HUBS_CSS}">
${templeId ? `<link rel="stylesheet" href="/css/temple-base.css?v=perf26"><link rel="stylesheet" href="/${templeId}/styles.css?v=${templeCssPin}"><link rel="stylesheet" href="/css/footer.css?v=8">` : ''}
<style>${BASE_CSS}${css}${MOBILE_SAFE_CSS}</style>
<!-- PUNICODEX-HERALD-BEACON-START -->
<link rel="stylesheet" href="/css/herald-beacon.css?v=1" media="print" onload="this.media='all'">
<noscript><link rel="stylesheet" href="/css/herald-beacon.css?v=1"></noscript>
<script src="/js/herald-beacon.js?v=1" defer></script>
<!-- PUNICODEX-HERALD-BEACON-END -->
<!-- PUNICODEX-COOKIE-CONSENT-START -->
<link rel="stylesheet" href="/css/cookie-consent.css?v=1" media="print" onload="this.media='all'">
<noscript><link rel="stylesheet" href="/css/cookie-consent.css?v=1"></noscript>
<script src="/js/cookie-consent.js?v=1" defer></script>
<!-- PUNICODEX-COOKIE-CONSENT-END -->
</head>
<body${templeId ? ' class="temple-page"' : ''}>
${templeId ? templeTabNavHtml(templeId, templeMeta(templeId).name, templeActive) : `${fullNavHtml('/store/')}${menuForPage('/store/')}`}
    <script src="/js/px-core.js?v=perf23" defer></script>
    ${templeId ? '<script src="/js/temple-base.js?v=2903489bdd" defer></script>' : `<script src="${PINS.NAV_HUBS_JS}" defer></script><script src="/js/main.js?v=perf12" defer></script>`}`;
}

// ─── Department entrance (/store/) ───
// Phase B Reliquary restructure: the store is a department store. The
// entrance page presents the departments; the merch grid itself lives at
// /store/merch/ (renderMerchIndex) and the art department at /store/art/.
function renderEntrance(colls, templeId = null) {
  const meta = templeId ? templeMeta(templeId) : null;
  const products = templeId ? colls.get(templeId) || [] : [];
  const pagePath = templeId ? `/store/${templeId}/` : '/store/';
  const merchPath = templeId ? `${MERCH}/${templeId}/` : `${MERCH}/`;
  const artPath = templeId ? `/${templeId}/art/` : '/store/art/';
  const pageName = meta ? `The Reliquary of ${meta.name}` : 'The Reliquary — Store of the Unicode Pantheon';
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: pageName,
    url: `${SITE_ORIGIN}${pagePath}`,
    hasPart: [
      {
        '@type': 'ProductCollection',
        name: 'Merch',
        url: `${SITE_ORIGIN}${merchPath}`,
        description: meta
          ? `Print-on-demand apparel, prints, drinkware and relics from ${meta.name}.`
          : 'Print-on-demand apparel, prints, drinkware and relics from every temple.',
      },
      {
        '@type': 'ProductCollection',
        name: 'Art',
        url: `${SITE_ORIGIN}${artPath}`,
        description: meta
          ? `The historical gallery, Commons studies and Creatives room of ${meta.name}.`
          : 'Scholarly creatives, tattoo art, temple galleries and the Commons.',
      },
    ],
  };
  const theme = meta?.colors?.primary
    ? `:root{--gold:${meta.colors.primary};--gold-bright:${meta.colors.secondary || '#F0D878'};--line:${meta.colors.primary}2e}`
    : '';

  return `${head({
    title: `${pageName} | PUNICODEX`,
    description: meta
      ? `The store of ${meta.name} — ${products.length} print-on-demand pieces under Merch, and the temple's historical gallery, Commons studies and Creatives room under Art.`
      : `The store of the Unicode Pantheon — ${colls.size} temple merch collections under Merch, and the Art department: scholarly creatives, tattoo art, temple galleries and the Commons.`,
    path: pagePath,
    collaborators: true,
    templeId,
    templeActive: 'store',
    css: `${theme}.store-hero{text-align:center;padding:5.5rem 0 2.5rem}.store-hero .pc-fx-stage{margin:0 auto 1.5rem}.store-hero h1{font-size:2.6rem;margin:.4rem 0 .6rem}.store-hero .tag{max-width:62ch;margin:0 auto}.dept-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:1.5rem;padding:2rem 0 4rem}.dept{position:relative;display:flex;flex-direction:column;gap:.6rem;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:2rem 1.75rem;transition:transform .25s ease,border-color .25s ease}.dept:hover{transform:translateY(-4px);border-color:var(--gold)}.dept .glyph{font-family:'Cinzel',serif;font-size:2.4rem;color:var(--gold);line-height:1}.dept h2{font-size:1.5rem;margin:.4rem 0 .2rem}.dept p{color:var(--dim);font-size:.95rem;flex:1}.dept .go{font-size:.78rem;letter-spacing:.16em;text-transform:uppercase;color:var(--gold)}.dept--soon{opacity:.85}.dept .soon{display:inline-block;font-size:.62rem;letter-spacing:.2em;text-transform:uppercase;color:#0a0a0c;background:var(--gold);padding:2px 8px;border-radius:999px;width:max-content}`,
  })}
<link rel="stylesheet" href="/css/pc-fx.css?v=1">
<div class="wrap">
  <div class="store-hero">
    <div class="pc-fx-stage pc-fx-brilliant-stage" role="img" aria-label="The Golden Brilliant — a faceted gem cut in gold, its facets catching the light">
      <canvas class="pc-fx-brilliant" aria-hidden="true"></canvas>
    </div>
    <span class="pill">Orders Open</span>
    <h1>${meta ? `THE RELIQUARY OF ${meta.name.toUpperCase()}` : 'THE RELIQUARY'}</h1>
    <p class="tag">${meta
      ? `The store of ${meta.name}. Two departments: <strong>Merch</strong> — the temple's own apparel, prints, drinkware and relics, printed on demand — and <strong>Art</strong> — the historical gallery, house Commons studies, and the Creatives room.`
      : `The store of the Unicode Pantheon. Two departments: <strong>Merch</strong> — every temple's line of apparel, prints, drinkware and relics, printed on demand — and <strong>Art</strong> — the visual life of the pantheon, from scholarly creatives to tattoo art to the galleries of the temples themselves.`}</p>
  </div>
  <div class="dept-grid">
    <a class="dept" href="${merchPath}">
      <span class="glyph" aria-hidden="true">◈</span>
      <h2>Merch</h2>
      <p>${meta
        ? `${products.length} pieces from ${meta.name} — tees, hoodies, prints, canvases, mugs, stickers and relics, each built from the temple's own mascot, seal and name lockup. Printed to order — shipping included.`
        : `${colls.size} temple collections — tees, hoodies, prints, canvases, mugs, stickers and relics, each built from the temple's own mascot, seal and name lockup. Printed to order — shipping included.`}</p>
      <span class="go">Enter the Merch Hall →</span>
    </a>
    <a class="dept" href="${artPath}">
      <span class="glyph" aria-hidden="true">❖</span>
      <h2>Art</h2>
      <p>${meta
        ? `The curated historical gallery of ${meta.name}, the temple's Commons studies, and the Creatives room opening to university artists.`
        : 'Scholarly creatives from verified university creators, tattoo art checked against the attested scripts, the curated galleries of the flagship temples — and the Commons, where contributors leave offerings of their own.'}</p>
      <span class="go">Enter the Art Department →</span>
    </a>
  </div>
  <p class="wrap" style="padding-bottom:2rem;color:var(--dim);font-size:.85rem;text-align:center">Every piece is printed to order — shipping included. <a href="/store/shipping/">Shipping</a> · <a href="/store/returns/">Returns &amp; refunds</a></p>
</div>
<script src="/js/pc-fx-core.js?v=1" defer></script>
<script src="/js/pc-fx-brilliant.js?v=1" defer></script>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
${footerHtml()}
</body></html>
`;
}

// ─── Art department (/store/art/) — the Art Directory ───
// The /creatives marketplace redesigned as the Reliquary's art room: the
// artworks themselves front and center, with categories as FILTERS (not
// destinations). All Art merges the static Commons/gallery collection with
// the Creatives API; the Creatives view remains creator work only. Temple
// Galleries additionally has its own ordered page at /store/art/galleries/.
const { PANTHEON_META } = require(path.join(ROOT, 'type', 'js', 'pantheon-meta.js'));
const GALLERY_DATA = require(path.join(ROOT, 'scripts', 'gallery-data.json'));

function galleryTemples() {
  const lex = new Map(LEXICON.map((e) => [e.id, e]));
  return Object.keys(GALLERY_DATA)
    .filter((id) => lex.has(id) && (GALLERY_DATA[id].images || []).length)
    .map((id) => {
      const e = lex.get(id);
      return {
        id,
        name: e.unicode || e.name || id,
        script: getOriginalScript(e) || '',
        images: GALLERY_DATA[id].images,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function renderArtDepartment() {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Art — the Art Directory of the Unicode Pantheon',
    url: `${SITE_ORIGIN}/store/art/`,
    hasPart: [
      { '@type': 'WebPage', name: 'Temple Galleries', url: `${SITE_ORIGIN}/store/art/galleries/` },
    ],
  };
  const traditions = Object.keys(PANTHEON_META)
    .map((id) => PANTHEON_META[id].label || id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const traditionFor = (id) => {
    const e = LEXICON_BY_ID.get(id);
    return (e && PANTHEON_META[e.pantheon] && PANTHEON_META[e.pantheon].label) || '';
  };
  const galleryItems = galleryTemples().map((t) => ({
    id: `gallery-${t.id}`,
    templeId: t.id,
    kind: 'gallery',
    title: t.name,
    description: `${t.images.length} works${t.script ? ` · ${t.script}` : ''}`,
    department: traditionFor(t.id),
    tags: ['historical', 'temple-gallery'],
    createdAt: '',
    thumbnailUrl: t.images[0].src,
    alt: t.images[0].alt || t.name,
    href: `/store/art/galleries/#${t.id}`,
    meta: 'Temple Gallery',
  }));

  // Every Commons work is listed, including archived flagship mascots.
  const COMMONS_DIR = path.join(ROOT, 'assets', 'ai-commons');
  const FAMILIES = ['classic-gold', 'anime', 'tattoo', 'bw-engraving', 'realism', 'masterpiece', 'oil', 'geometric'];
  const commonsByDeity = new Map();
  let commonsItems = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(COMMONS_DIR, 'manifest.json'), 'utf8'));
    commonsItems = (manifest.items || []).map((item) => ({
      id: item.id,
      templeId: item.templeId,
      kind: 'commons',
      title: item.title,
      description: `${item.family.replace(/-/g, ' ')} · ${item.license} · attribution required`,
      department: traditionFor(item.templeId),
      tags: item.tags,
      createdAt: item.generatedAt || '',
      thumbnailUrl: item.src,
      alt: `${item.title} — PuniCodex Studio`,
      href: `/${item.templeId}/art/?view=commons&art=${encodeURIComponent(item.id)}`,
      meta: 'PuniCodex Studio · Commons',
    }));
  } catch {
    for (const f of fs.readdirSync(COMMONS_DIR).filter((f) => f.endsWith('.jpg'))) {
      const m = f.match(/^(.+?)-v(\d+\.\d+)\.jpg$/) || f.match(/^([a-z]+)\.jpg$/);
      if (!m) continue;
      let deity = m[1];
      const fam = FAMILIES.find((x) => deity.endsWith('-' + x));
      if (fam) deity = deity.slice(0, -(fam.length + 1));
      if (!commonsByDeity.has(deity)) commonsByDeity.set(deity, []);
      commonsByDeity.get(deity).push(f);
    }
    commonsItems = [...commonsByDeity.entries()].map(([id, files]) => {
      const e = LEXICON_BY_ID.get(id);
      const f = files.sort()[0];
      const study = (f.match(/-v(\d+\.\d+)\.jpg$/) || [])[1] || 'studio';
      const family = FAMILIES.find((x) => f.includes(`-${x}-`)) || 'classic-gold';
      return {
        id: `commons-${id}`,
        templeId: id,
        kind: 'commons',
        title: e ? e.unicode : id,
        description: `study v${study} · CC BY 4.0 · attribution required`,
        department: traditionFor(id),
        tags: ['commons', family],
        createdAt: study === 'studio' ? '' : study,
        thumbnailUrl: `/assets/ai-commons/${f}`,
        alt: `${e ? e.unicode : id} — PuniCodex studio ${family.replace(/-/g, ' ')}`,
        href: `/${id}/art/?view=commons`,
        meta: 'PuniCodex Studio · Commons',
      };
    });
  }
  const staticArt = [...galleryItems, ...commonsItems];
  const staticCard = (a) => `<a class="art-card" href="${esc(a.href)}" data-gid="${esc(a.templeId)}" data-kind="${a.kind}">
      <div class="imgbox"><img src="${esc(a.thumbnailUrl)}" alt="${esc(a.alt)}" loading="lazy"${a.kind === 'commons' ? ' width="512" height="512"' : ''}></div>
      <div class="body"><div class="sub">${esc(a.meta)}</div><h3>${esc(a.title)}</h3>
      <div class="sub" style="text-transform:none;letter-spacing:0">${esc(a.description)}</div></div>
    </a>`;
  const galleryCovers = galleryItems.map(staticCard).join('\n    ');
  const commonsCards = commonsItems.map(staticCard).join('\n    ');
  const allStaticCards = staticArt.map(staticCard).join('\n    ');
  const commonsCount = commonsItems.length;

  return `${head({
    title: 'Art — Tattoo Art, Creatives, the Commons & Temple Galleries | PUNICODEX',
    description:
      'The Art Directory of the Unicode Pantheon: licensed mythological artwork from verified university creators — filter by tradition, style and tattoo-ready pieces — plus the Commons and the curated Temple Galleries.',
    path: '/store/art/',
    css: `.art-hero{text-align:center;padding:4.5rem 0 1.5rem}.art-hero h1{font-size:2.6rem;margin:.4rem 0 .6rem}.art-hero .tag{max-width:64ch;margin:0 auto}.art-cats{display:flex;flex-wrap:wrap;gap:.5rem;justify-content:center;padding:1rem 0 0}.art-cat{border:1px solid var(--line);background:none;color:var(--dim);border-radius:999px;padding:.4rem 1.1rem;font-size:.8rem;letter-spacing:.08em;cursor:pointer;font-family:inherit}.art-cat.active,.art-cat:hover{color:var(--gold);border-color:var(--gold)}.art-filters{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;padding:1.4rem 0 .6rem}.art-filters input,.art-filters select{background:#0e0e12;border:1px solid var(--line);border-radius:8px;color:var(--ink);padding:.55rem .8rem;font-size:.88rem;font-family:inherit}.art-filters input{min-width:220px;flex:1}.art-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:1.25rem;padding:1.4rem 0 4rem}.art-card{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:block;color:var(--ink);text-decoration:none;transition:transform .25s ease,border-color .25s ease}.art-card:hover{transform:translateY(-4px);border-color:var(--gold)}.art-card .imgbox{aspect-ratio:1;background:#0c0c10;overflow:hidden}.art-card img{width:100%;height:100%;object-fit:cover;display:block}.art-card .body{padding:.8rem .95rem 1rem}.art-card h3{font-size:.95rem;color:var(--ink);font-family:'Spectral',Georgia,serif;margin:0 0 .15rem}.art-card .sub{font-size:.72rem;color:var(--dim);letter-spacing:.06em;text-transform:uppercase}.art-card .price{color:var(--gold);font-family:'Cinzel',serif;margin-top:.35rem;font-size:1rem}.art-empty{border:1px dashed var(--line);border-radius:12px;padding:2.5rem 1.5rem;text-align:center;color:var(--dim);line-height:1.8}`,
  })}
<link rel="stylesheet" href="/css/pc-fx.css?v=1">
<div class="wrap">
  <div class="art-hero">
    <div class="pc-fx-stage pc-fx-muse-stage" role="img" aria-label="The Muse Flame — a living flame of inspiration">
      <canvas class="pc-fx-muse" aria-hidden="true"></canvas>
    </div>
    <span class="pill">The Art Directory</span>
    <h1>ART</h1>
    <p class="tag">Every visual thread of the pantheon in one directory — licensed artwork from verified university creators, tattoo-ready pieces, the growing Commons, and the curated galleries of the temples themselves.</p>
  </div>
  <div class="art-cats" role="tablist" aria-label="Art categories">
    <button class="art-cat active" data-cat="all" role="tab">All Art</button>
    <button class="art-cat" data-cat="creatives" role="tab">Creatives</button>
    <button class="art-cat" data-cat="commons" role="tab">The Commons</button>
    <button class="art-cat" data-cat="galleries" role="tab">Temple Galleries</button>
  </div>
  <div id="art-directory">
    <div class="art-filters">
      <input id="art-q" type="search" placeholder="Search by title, myth, or style…" aria-label="Search artworks">
      <select id="art-tradition" aria-label="Filter by tradition">
        <option value="">All Traditions</option>
        ${traditions.map((t) => `<option value="${esc(t.toLowerCase())}">${esc(t)}</option>`).join('')}
      </select>
      <select id="art-tag" aria-label="Filter by tag">
        <option value="">All Tags</option>
        <option value="mascot">Mascots</option>
        <option value="anime">Anime</option>
        <option value="realism">Realism</option>
        <option value="masterpiece">Masterpiece</option>
        <option value="tattoo">Tattoo-ready</option>
        <option value="bw-engraving">Black &amp; white engraving</option>
        <option value="oil">Oil painting</option>
        <option value="geometric">Geometric</option>
        <option value="classic-gold">Classic gold</option>
      </select>
      <select id="art-sort" aria-label="Sort artworks">
        <option value="newest">Newest First</option>
        <option value="oldest">Oldest First</option>
        <option value="az">A – Z</option>
      </select>
    </div>
    <div class="art-grid" id="art-grid">
    ${allStaticCards}
    </div>
    <div class="art-empty" id="art-empty" hidden></div>
  </div>
  <div id="art-galleries" hidden>
    <p style="color:var(--dim);padding:1rem 0 0;max-width:70ch">One cover from every flagship temple's curated gallery — the full, in-order story lives on the <a href="/store/art/galleries/">Temple Galleries page</a>.</p>
    <div class="art-grid">
    ${galleryCovers}
    </div>
  </div>
  <div id="art-commons" hidden>
    <p style="color:var(--dim);padding:1rem 0 0;max-width:70ch">Rights-cleared mythological art in the house style — gold on void — free for all under <strong>CC BY 4.0</strong>. The studio's first collection is live: <strong>${commonsCount} works across ${new Set(commonsItems.map((item) => item.templeId)).size} beings</strong>, each linked to its temple's art room. Student and contributor collections join as the university door opens.</p>
    <div class="art-grid">
    ${commonsCards}
    </div>
  </div>
  <div id="art-creatives" hidden>
    <p style="color:var(--dim);padding:1rem 0 0;max-width:70ch">Licensed mythological artwork from verified university creators and independent artists — <strong>credited always, paid properly</strong>. The first artists are being gathered; the university door opens first.</p>
    <div id="art-directory-creatives">
      <div class="art-filters">
        <input id="art-q2" type="search" placeholder="Search by title, myth, or style…" aria-label="Search artworks">
        <select id="art-tradition2" aria-label="Filter by tradition">
          <option value="">All Traditions</option>
          ${traditions.map((t) => `<option value="${esc(t.toLowerCase())}">${esc(t)}</option>`).join('')}
        </select>
      </div>
      <div class="art-grid" id="art-grid2"></div>
      <div class="art-empty" id="art-empty2" hidden></div>
    </div>
  </div>
</div>
<script type="application/json" id="art-static-data">${JSON.stringify(staticArt).replace(/</g, '\\u003c')}</script>
<script src="/js/pc-fx-core.js?v=1" defer></script>
<script src="/js/pc-fx-muse.js?v=1" defer></script>
<script>
(function () {
  var API = '/api/v1/creatives/';
  var STATIC_ART = JSON.parse(document.getElementById('art-static-data').textContent);
  var state = { cat: 'all', q: '', tradition: '', tag: '', sort: 'newest', assets: STATIC_ART.slice(), creatives: [] };
  var grid = document.getElementById('art-grid');
  var empty = document.getElementById('art-empty');
  var dirEl = document.getElementById('art-directory');
  var galEl = document.getElementById('art-galleries');
  var comEl = document.getElementById('art-commons');
  var creEl = document.getElementById('art-creatives');
  var grid2 = document.getElementById('art-grid2');
  var empty2 = document.getElementById('art-empty2');

  // Every pill selection is URL-addressable (?view=) with its own canonical —
  // each filtered state of the directory is an indexable page.
  var VIEW_META = {
    all: { path: '/store/art/', title: 'Art — Tattoo Art, Creatives, the Commons & Temple Galleries | PUNICODEX' },
    creatives: { path: '/store/art/?view=creatives', title: 'Creatives — Licensed Mythological Art | PUNICODEX' },
    commons: { path: '/store/art/?view=commons', title: 'The Commons — Free Mythological Art (CC BY 4.0) | PUNICODEX' },
    galleries: { path: '/store/art/?view=galleries', title: 'Temple Galleries — Art the Temples Kept | PUNICODEX' }
  };
  function syncUrl() {
    var m = VIEW_META[state.cat] || VIEW_META.all;
    if (history.replaceState) history.replaceState(null, '', m.path);
    var link = document.querySelector('link[rel="canonical"]');
    if (link) link.setAttribute('href', 'https://punicodex.com' + m.path);
    document.title = m.title;
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function showView() {
    dirEl.hidden = state.cat !== 'all';
    galEl.hidden = state.cat !== 'galleries';
    comEl.hidden = state.cat !== 'commons';
    creEl.hidden = state.cat !== 'creatives';
    if (!dirEl.hidden) render();
    if (!creEl.hidden) render2();
    syncUrl();
  }

  function card(a) {
    var isStatic = a.kind === 'gallery' || a.kind === 'commons';
    var href = isStatic ? a.href : '/creatives/?asset=' + encodeURIComponent(a.id);
    var meta = isStatic ? a.meta : [a.creatorName, a.department].filter(Boolean).join(' · ');
    var detail = isStatic ? esc(a.description || '') : '<span class="price">' + ((a.priceCents > 0) ? '$' + (a.priceCents / 100).toFixed(2) : 'Free') + '</span>';
    return '<a class="art-card" href="' + esc(href) + '"' + (isStatic ? ' data-kind="' + esc(a.kind) + '"' : '') + '>' +
      '<div class="imgbox"><img src="' + esc(a.thumbnailUrl || a.previewUrl || '') + '" alt="' + esc(a.alt || a.title) + '" loading="lazy"></div>' +
      '<div class="body"><div class="sub">' + esc(meta) + '</div><h3>' + esc(a.title) + '</h3>' +
      '<div class="sub" style="text-transform:none;letter-spacing:0">' + detail + '</div></div></a>';
  }

  function applyFilters(list, q, tradition, tag) {
    if (q) list = list.filter(function (a) { return (a.title + ' ' + (a.description || '') + ' ' + (a.tags || []).join(' ')).toLowerCase().indexOf(q) !== -1; });
    if (tradition) list = list.filter(function (a) { return (a.department || '').toLowerCase() === tradition; });
    if (tag === 'tattoo') list = list.filter(function (a) { return (a.tags || []).indexOf('tattoo') !== -1 || /tattoo/i.test((a.tags || []).join(' ')); });
    return list;
  }
  function sortList(list) {
    if (state.sort === 'az') list.sort(function (a, b) { return a.title < b.title ? -1 : 1; });
    if (state.sort === 'newest') list.sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
    if (state.sort === 'oldest') list.sort(function (a, b) { return String(a.createdAt || '').localeCompare(String(b.createdAt || '')); });
    return list;
  }

  function render() {
    var list = sortList(applyFilters(state.assets.slice(), state.q.toLowerCase(), state.tradition, state.tag));
    grid.innerHTML = list.map(card).join('');
    var isEmpty = !list.length;
    empty.hidden = !isEmpty;
    empty.innerHTML = state.tag === 'tattoo'
      ? 'No tattoo-ready pieces match these filters yet. Try a broader search.'
      : 'No artworks match these filters yet. Try a broader search.';
  }
  function render2() {
    var q = (document.getElementById('art-q2').value || '').toLowerCase();
    var tradition = document.getElementById('art-tradition2').value;
    var list = sortList(applyFilters(state.creatives.slice(), q, tradition, ''));
    grid2.innerHTML = list.map(card).join('');
    var isEmpty = !list.length;
    empty2.hidden = !isEmpty;
    empty2.innerHTML = 'The first artists are being gathered. Verified university creators and independents will license their mythological work here — open the <a href="/university-sponsorship/" style="color:var(--gold)">university door</a> to join the first cohort.';
  }

  async function load() {
    try {
      var res = await fetch(API + '?limit=500');
      var json = await res.json();
      var assets = (json.success && json.data && json.data.assets) || [];
      state.creatives = assets.map(function (a) {
        return Object.assign({}, a, { kind: 'creative', href: '', meta: '' });
      });
    } catch (e) { state.creatives = []; }
    state.assets = STATIC_ART.concat(state.creatives);
    render();
    if (!creEl.hidden) render2();
  }

  document.querySelectorAll('.art-cat').forEach(function (b) {
    b.addEventListener('click', function () {
      document.querySelectorAll('.art-cat').forEach(function (x) { x.classList.remove('active'); });
      b.classList.add('active');
      state.cat = b.getAttribute('data-cat');
      showView();
    });
  });
  document.getElementById('art-q').addEventListener('input', function (e) { state.q = e.target.value; render(); });
  document.getElementById('art-tradition').addEventListener('change', function (e) { state.tradition = e.target.value; render(); });
  document.getElementById('art-tag').addEventListener('change', function (e) { state.tag = e.target.value; render(); });
  document.getElementById('art-sort').addEventListener('change', function (e) { state.sort = e.target.value; render(); });
  document.getElementById('art-q2').addEventListener('input', render2);
  document.getElementById('art-tradition2').addEventListener('change', render2);

  // Deep-link: ?view=creatives|tattoo|commons|galleries opens that pill.
  try {
    var v = new URLSearchParams(location.search).get('view');
    if (v === 'tattoo') {
      state.tag = 'tattoo';
      var tagSel = document.getElementById('art-tag');
      if (tagSel) tagSel.value = 'tattoo';
    } else if (v && VIEW_META[v]) {
      state.cat = v;
      document.querySelectorAll('.art-cat').forEach(function (x) { x.classList.toggle('active', x.getAttribute('data-cat') === v); });
    }
  } catch (e) {}

  load();
  showView();
})();
</script>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
${footerHtml()}
</body></html>
`;
}

// ─── Temple Galleries (/store/art/galleries/) — the ordered story-scroll ───
// Every flagship temple's curated gallery, in alphabetical order — walk the
// pantheon through its art. Data: scripts/gallery-data.json (canonical).
function renderArtGalleries() {
  const temples = galleryTemples();
  const payload = temples.map((t) => ({
    id: t.id,
    name: t.name,
    script: t.script,
    count: t.images.length,
  }));
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Temple Galleries — the pantheon in art',
    url: `${SITE_ORIGIN}/store/art/galleries/`,
  };

  return `${head({
    title: 'Temple Galleries — the Pantheon in Art | PUNICODEX',
    description: `Every flagship temple's curated gallery in one long scroll, A–Z — ${temples.length} temples, ${temples.reduce((n, t) => n + t.images.length, 0)} works of mythology in art.`,
    path: '/store/art/galleries/',
    css: `.gal-hero{text-align:center;padding:4.5rem 0 2rem}.gal-hero h1{font-size:2.4rem;margin:.4rem 0 .6rem}.gal-hero .tag{max-width:64ch;margin:0 auto}.gal-temple{padding:2.2rem 0;border-top:1px solid var(--line)}.gal-temple-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:.7rem;margin-bottom:1.1rem}.gal-temple-head h2{font-size:1.5rem;margin:0}.gal-script{color:var(--gold);font-size:1.05rem}.gal-count{color:var(--dim);font-size:.75rem;letter-spacing:.12em;text-transform:uppercase}.gal-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:1rem}.gal-fig{margin:0}.gal-fig img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:10px;border:1px solid var(--line);display:block;background:#0c0c10}.gal-fig figcaption{font-size:.78rem;color:var(--dim);line-height:1.5;padding:.5rem .1rem 0}.gal-enter{font-size:.72rem;letter-spacing:.16em;text-transform:uppercase;color:var(--gold);text-decoration:none;white-space:nowrap}.gal-enter:hover{color:var(--gold-bright)}.gal-fig{cursor:zoom-in}.gal-fig img{transition:transform .25s ease}.gal-fig:hover img{transform:scale(1.015)}.gal-lightbox{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;padding:2.5rem 1.25rem;background:rgba(5,5,6,.92);backdrop-filter:blur(8px)}.gal-lightbox[hidden]{display:none}.gal-lb-panel{max-width:min(1080px,94vw);max-height:92vh;overflow:auto;background:#121216;border:1px solid var(--line);border-radius:14px;padding:1.1rem}.gal-lb-panel img{width:100%;height:auto;display:block;border-radius:8px}.gal-lb-meta{padding:1rem .2rem .2rem;font-size:.85rem;color:var(--dim);line-height:1.7}.gal-lb-meta strong{color:var(--ink)}.gal-lb-license{display:inline-block;margin-top:.4rem;font-size:.72rem;letter-spacing:.1em;text-transform:uppercase;border:1px solid var(--line);border-radius:999px;padding:.2rem .7rem;color:var(--gold)}.gal-lb-links{margin-top:.7rem;display:flex;gap:1.1rem;flex-wrap:wrap}.gal-lb-links a{color:var(--gold);text-decoration:none}.gal-lb-links a:hover{text-decoration:underline}.gal-lb-close{position:absolute;top:.9rem;right:1.1rem;background:none;border:1px solid var(--line);color:var(--ink);border-radius:8px;font-size:1.15rem;width:2.4rem;height:2.4rem;cursor:pointer}`,
  })}
<div class="wrap">
  <div class="gal-hero">
    <span class="pill">The Reliquary · Art</span>
    <h1>TEMPLE GALLERIES</h1>
    <p class="tag">The pantheon told through its art — every flagship temple's curated gallery in one continuous scroll, from the first name to the last.</p>
  </div>
  <div id="gal-scroll"></div>
  <p class="wrap" style="padding:2rem 0 3rem;color:var(--dim);font-size:.85rem;text-align:center">Images are curated from Wikimedia Commons and link back to their sources. Back to the <a href="/store/art/">Art Directory</a>.</p>
</div>
<script type="application/json" id="gal-data">${JSON.stringify(temples).replace(/</g, '\\u003c')}</script>
<script>
(function () {
  var data = JSON.parse(document.getElementById('gal-data').textContent);
  var host = document.getElementById('gal-scroll');
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ix2t(ix) { return ix; }
  data.forEach(function (t, ix) { t.ix = ix; });
  // ── Lightbox: expand any artwork, with honest licensing details ──
  var lb = document.createElement('div');
  lb.className = 'gal-lightbox';
  lb.hidden = true;
  lb.innerHTML = '<button class="gal-lb-close" aria-label="Close">×</button><div class="gal-lb-panel" role="dialog" aria-modal="true"><img alt=""><div class="gal-lb-meta"></div></div>';
  document.body.appendChild(lb);
  var lbImg = lb.querySelector('img');
  var lbMeta = lb.querySelector('.gal-lb-meta');
  function larger(src) { return src.replace(/(\d+)px-/, '1600px-'); }
  function openLightbox(tIx, iIx) {
    var t = data[tIx]; var im = t.images[iIx];
    if (!t || !im) return;
    lbImg.src = larger(im.src);
    lbImg.alt = im.alt || t.name;
    var license = im.license ? '<span class="gal-lb-license">' + esc(im.license) + '</span>' : '';
    var artist = im.artist ? '<div><strong>Artist:</strong> ' + esc(im.artist) + '</div>' : '';
    lbMeta.innerHTML =
      '<div><strong>' + esc(t.name) + (t.script ? ' · ' + esc(t.script) : '') + '</strong></div>' +
      (im.alt ? '<div>' + esc(im.alt) + '</div>' : '') + artist +
      '<div>' + license + '</div>' +
      '<div class="gal-lb-links">' +
      (im.sourceUrl ? '<a href="' + esc(im.sourceUrl) + '" target="_blank" rel="noopener">Source &amp; full license on Wikimedia Commons →</a>' : '') +
      '<a href="/' + esc(t.id) + '/">Enter the ' + esc(t.name) + ' temple →</a></div>';
    lb.hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeLightbox() { lb.hidden = true; document.body.style.overflow = ''; }
  lb.addEventListener('click', function (e) { if (e.target === lb || e.target.closest('.gal-lb-close')) closeLightbox(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeLightbox(); });
  host.addEventListener('click', function (e) {
    var f = e.target.closest('.gal-fig');
    if (f) openLightbox(+f.getAttribute('data-t'), +f.getAttribute('data-i'));
  });
  host.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var f = e.target.closest('.gal-fig');
    if (f) openLightbox(+f.getAttribute('data-t'), +f.getAttribute('data-i'));
  });
  host.innerHTML = data.map(function (t) {
    var figs = t.images.map(function (im, ix) {
      return '<figure class="gal-fig" data-t="' + ix2t(t.ix) + '" data-i="' + ix + '" tabindex="0" role="button" aria-label="Enlarge: ' + esc(im.alt || t.name) + '"><img src="' + esc(im.src) + '" alt="' + esc(im.alt || t.name) + '" loading="lazy">' +
        (im.alt ? '<figcaption>' + esc(im.alt) + '</figcaption>' : '') + '</figure>';
    }).join('');
    return '<section class="gal-temple" id="' + esc(t.id) + '">' +
      '<div class="gal-temple-head"><h2>' + esc(t.name) + '</h2>' +
      (t.script ? '<span class="gal-script">' + esc(t.script) + '</span>' : '') +
      '<span class="gal-count">' + t.images.length + ' works</span>' +
      '<a class="gal-enter" href="/' + esc(t.id) + '/">Enter the temple →</a></div>' +
      '<div class="gal-grid">' + figs + '</div></section>';
  }).join('');
  if (location.hash) {
    var el = document.getElementById(location.hash.slice(1));
    if (el) setTimeout(function () { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 60);
  }
})();
</script>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
${footerHtml()}
</body></html>
`;
}

// ─── Merch hall (/store/merch/) — the collections grid ───
function renderMerchIndex(colls) {
  // Strict A–Z by temple id: all the A temples first, then B, and so on.
  const entries = [...colls.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const cards = entries
    .map(([id, products]) => {
      const meta = templeMeta(id);
      const sorted = products.slice().sort((a, b) => KIND_ORDER.indexOf(a.id.split('-').pop()) - KIND_ORDER.indexOf(b.id.split('-').pop()));
      const img = cardImage(sorted[0], meta);
      return `<a class="card" href="${MERCH}/${id}/" data-product-id="${esc(id)}" data-pantheon="${esc(meta.pantheon)}" data-name="${esc(meta.name.toLowerCase())}">
  <div class="imgbox" style="position:relative">${imgTag(img, `${meta.name} Reliquary collection — restored ${meta.pantheon} merchandise`)}${cardArtOverlay(sorted[0], id, products)}</div>
  <div class="body">
    <div class="sub">${esc(meta.pantheon)}${meta.rentalTier ? ` · Tier ${meta.rentalTier}` : ''}</div>
    <h3>${esc(meta.name)}</h3>
    <div class="sub" style="text-transform:none;letter-spacing:0">${products.length} pieces · ${priceRange(products)}</div>
  </div>
</a>`;
    })
    .join('\n');

  const pantheons = [...new Set([...colls.values()].map((_, i) => i))];
  const pills = ['All', ...new Set([...colls.keys()].map((id) => templeMeta(id).pantheon).filter(Boolean))].sort();

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Merch — Temple Collections & Prints',
    url: `${SITE_ORIGIN}${MERCH}/`,
    mainEntity: {
      '@type': 'ItemList',
      itemListElement: entries.map(([id], i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: templeMeta(id).name,
        url: `${SITE_ORIGIN}${MERCH}/${id}/`,
      })),
    },
  };

  return `${head({
    title: 'Merch — Temple Collections & Prints | PUNICODEX',
    description: `Print-on-demand relics of the Unicode Pantheon — ${colls.size} temple collections, each with its own line of apparel, prints, drinkware and relics.`,
    path: `${MERCH}/`,
    css: `.store-hero{text-align:center;padding:5.5rem 0 2.5rem}.store-hero .pc-fx-stage{margin:0 auto 1.5rem}.store-hero h1{font-size:2.6rem;margin:.4rem 0 .6rem}.store-hero .tag{max-width:62ch;margin:0 auto}`,
    collaborators: true,
  })}
<link rel="stylesheet" href="/css/pc-fx.css?v=1">
<div class="wrap crumbs"><a href="/store/">The Reliquary</a> · <span style="color:var(--gold)">Merch</span></div>
<div class="wrap">
  <div class="store-hero">
    <div class="pc-fx-stage pc-fx-brilliant-stage" role="img" aria-label="The Golden Brilliant — a faceted gem cut in gold, its facets catching the light">
      <canvas class="pc-fx-brilliant" aria-hidden="true"></canvas>
    </div>
    <span class="pill">Orders Open</span>
    <h1>MERCH</h1>
    <p class="tag">Sacred artifacts from the Pantheon, printed on demand. Every temple keeps a collection — choose one, and its whole line of apparel, prints, drinkware and relics opens to you.</p>
  </div>
  <div class="filters" id="filters">
    <input id="q" type="search" placeholder="Search the collections…" aria-label="Search collections">
    ${pills.map((p, i) => `<button class="fpill${i === 0 ? ' active' : ''}" data-f="${esc(p === 'All' ? 'all' : p)}">${esc(p)}</button>`).join('\n    ')}
  </div>
  <div class="grid" id="grid">
${cards}
  </div>
</div>
<script src="/js/pc-fx-core.js?v=1" defer></script>
<script src="/js/pc-fx-brilliant.js?v=1" defer></script>
<script>
(function(){
  function pxTrack(n,p){if(window.px&&window.px.track)window.px.track(n,p||{})}
  var q = document.getElementById('q');
  var pills = Array.prototype.slice.call(document.querySelectorAll('.fpill'));
  var cards = Array.prototype.slice.call(document.querySelectorAll('#grid .card'));
  var filter = 'all';
  function apply(){
    var needle = (q.value || '').toLowerCase();
    cards.forEach(function(c){
      var okPan = filter === 'all' || c.getAttribute('data-pantheon') === filter;
      var okQ = !needle || c.getAttribute('data-name').indexOf(needle) !== -1;
      c.style.display = okPan && okQ ? '' : 'none';
    });
  }
  pills.forEach(function(p){ p.addEventListener('click', function(){
    pills.forEach(function(x){ x.classList.remove('active'); });
    p.classList.add('active');
    filter = p.getAttribute('data-f');
    apply();
  }); });
  q.addEventListener('input', apply);

  document.getElementById('grid').addEventListener('click', function(e){
    var card = e.target.closest('.card');
    if (!card) return;
    var pid = card.getAttribute('data-product-id');
    if (pid) pxTrack('store_product_view', { product_id: pid });
  });

  (function orderBanner(){
    var params = new URLSearchParams(window.location.search);
    var orderRef = params.get('order');
    if (!orderRef) return;
    var filters = document.getElementById('filters');
    var banner = document.createElement('div');
    banner.setAttribute('role','status');
    banner.style.cssText = 'max-width:720px;margin:0 auto 1.5rem;padding:1rem 1.25rem;border:1px solid rgba(212,175,55,0.4);border-radius:10px;background:rgba(212,175,55,0.08);color:var(--ink);text-align:center;font-size:0.95rem;';
    if (params.get('canceled')) {
      banner.textContent = 'Order ' + orderRef + ' was canceled — nothing was charged.';
      filters.parentNode.insertBefore(banner, filters);
      return;
    }
    banner.textContent = 'Confirming order ' + orderRef + '…';
    filters.parentNode.insertBefore(banner, filters);
    fetch('/api/store/orders/?ref=' + encodeURIComponent(orderRef) + '&session_id=' + encodeURIComponent(params.get('session_id') || ''))
      .then(function(r){ return r.json().then(function(j){ return {ok:r.ok, json:j}; }); })
      .then(function(r){
        if (!r.ok) throw new Error('not found');
        var lines = {
          paid: 'Payment received — your piece is being prepared for the print house.',
          fulfillment_queued: 'Payment received — our studio is preparing this handcrafted piece.',
          sent_to_fulfillment: 'Confirmed and at the print house. We email you the moment it ships.',
          shipped: 'Shipped' + (r.json.carrier ? ' via ' + r.json.carrier : '') + '.',
          delivered: 'Delivered — may it carry the temple’s presence into your home.'
        };
        banner.innerHTML = '<strong>' + (r.json.productName || 'Your order') + '</strong> (' + r.json.orderRef + ')<br>' + (lines[r.json.status] || 'Order received — we will keep you posted.');
        if ((params.get('paid') || r.json.status !== 'pending_payment') && r.json.grossCents) {
          pxTrack('store_checkout_complete', { amount: r.json.grossCents / 100, currency: 'USD' });
        }
      })
      .catch(function(){
        banner.textContent = 'Order ' + orderRef + ' received — confirmation is on its way to your email.';
      });
  })();
})();
</script>
<p class="wrap" style="padding-bottom:2rem;color:var(--dim);font-size:.85rem;text-align:center">Every piece is printed to order — shipping included. <a href="/store/shipping/">Shipping</a> · <a href="/store/returns/">Returns &amp; refunds</a></p>

<!-- PUNICODEX-UNIVERSITY-COLLABORATORS-BODY-START -->
<div id="university-collaborators-strip" role="complementary" aria-label="Academic Collaborators"></div>
<!-- PUNICODEX-UNIVERSITY-COLLABORATORS-BODY-END -->
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
${footerHtml()}
</body></html>
`;
}

// ─── Collection page ───
// Curated kind groups give the collection structure. A future product kind
// joins an existing group or lands in "More from the Collection" — a fresh
// batch is a data change, never a redesign.
const KIND_GROUPS = [
  { label: 'Wearables', kinds: ['tee', 'hoodie', 'crewneck', 'cap', 'tote'] },
  { label: 'Art & Prints', kinds: ['print', 'canvas'] },
  { label: 'Relics & Objects', kinds: ['mug', 'tumbler', 'sticker', 'pin', 'notebook', 'phonecase'] },
];

function renderCollection(id, products) {
  const meta = templeMeta(id);
  // Strict A–Z across the whole collection (cap, canvas, crewneck, hoodie,
  // mug, notebook, …) — no kind grouping; visitors scan by name.
  const sorted = products.slice().sort((a, b) => {
    const ka = a.id.split('-').pop();
    const kb = b.id.split('-').pop();
    return ka.localeCompare(kb);
  });
  const cardHtml = (p) => {
    const kind = p.id.split('-').pop();
    return `<a class="card" href="${MERCH}/${id}/${kind}/" data-product-id="${esc(p.id)}">
  <div class="imgbox" style="position:relative">${imgTag(cardImage(p, meta), p.name)}${cardArtOverlay(p, id, products)}</div>
  <div class="body">
    <div class="sub">${esc(kindLabel(kind))}</div>
    <h3>${esc(p.name)}</h3>
    <div class="price">${money(p.price)}</div>
  </div>
</a>`;
  };

  const groupsHtml = `  <div class="grid grid--group">
${sorted.map(cardHtml).join('\n')}
  </div>`;

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: `${meta.name} Collection — PuniCodex Reliquary`,
    url: `https://punicodex.com${MERCH}/${id}/`,
    hasPart: sorted.map((p) => ({
      '@type': 'Product',
      name: p.name,
      url: `https://punicodex.com${MERCH}/${id}/${p.id.split('-').pop()}/`,
      offers: { '@type': 'Offer', price: p.price.toFixed(2), priceCurrency: 'USD' },
    })),
  };

  const heroImg = meta.mascotPath || cardImage(sorted[0], meta);
  const heroDims = imageDims(heroImg);

  return `${head({
    title: `${meta.name} Collection | PUNICODEX Reliquary`,
    description: clampDescription(
      `The complete ${meta.name} line — ${products.length} print-on-demand pieces: ${meta.tagline}`
    ),
    path: `${MERCH}/${id}/`,
    image: absUrl(heroImg),
    imageWidth: heroDims[0],
    imageHeight: heroDims[1],
    templeId: id === 'punicodex' ? null : id,
    templeActive: 'merch',
  })}
<div class="wrap crumbs"><a href="${id === 'punicodex' ? '/store/' : `/store/${id}/`}">The Reliquary of ${esc(meta.name)}</a> · <span style="color:var(--gold)">Merch</span></div>
<div class="wrap">
  <div class="hero">
    <img src="${esc(heroImg)}" alt="${esc(`${meta.name} — restored temple mascot artwork`)}" width="${heroDims[0]}" height="${heroDims[1]}">
    <div>
      <span class="pill">${esc(meta.pantheon)}</span>${meta.greek ? ` <span class="pill">${esc(meta.greek)}</span>` : ''}
      <h1>${esc(meta.name)}</h1>
      <p class="tag">${esc(meta.tagline)}</p>
      <p class="sub" style="color:var(--dim);font-size:.8rem;margin-top:.8rem;letter-spacing:.06em;text-transform:uppercase">${products.length} pieces · ${priceRange(products)} · printed on demand</p>
    </div>
  </div>
  <div class="section-head">
    <h2>The Foundation Collection</h2>
    <p>${products.length} pieces built from the temple's own materials — the mascot, the temple seal and the name lockup — printed to order.</p>
  </div>
${groupsHtml}
  <section class="creator-editions" aria-label="Creator Editions">
    <div class="section-head" style="border-bottom:none">
      <h2>Creator Editions</h2>
      <p>Designs by verified university creators, inspired by ${esc(meta.name)} and sold with their consent — half of every sale goes to the creator.</p>
    </div>
    <div id="ce-grid">
      <div class="ce-empty">No creator editions for ${esc(meta.name)} yet. When a verified creator publishes work inspired by this temple, it appears here.<br><a href="/creatives/">The Creative Marketplace →</a></div>
    </div>
  </section>
  <p class="wrap" style="padding-bottom:3rem;color:var(--dim);font-size:.85rem">Every piece is printed to order — shipping included. Curious about the name itself? <a href="${esc(meta.url)}">Enter the ${esc(meta.name)} temple →</a></p>
</div>
<script>
(function(){
  var templeId = ${JSON.stringify(id)};
  var grid = document.getElementById('ce-grid');
  if (!grid || !window.fetch) return;
  fetch('/api/store/products/').then(function(r){ return r.ok ? r.json() : null; }).then(function(data){
    if (!data || !data.products) return;
    var editions = data.products.filter(function(p){ return p.temple === templeId; });
    if (!editions.length) return;
    grid.innerHTML = '<div class="grid grid--group">' + editions.map(function(p){
      var by = p.creator && p.creator.name ? p.creator.name + (p.creator.university ? ' · ' + p.creator.university : '') : 'Verified creator';
      return '<a class="card" href="/creatives/">' +
        '<div class="imgbox"><img src="' + p.image + '" alt="' + p.name.replace(/"/g, '&quot;') + '" loading="lazy"></div>' +
        '<div class="body"><div class="sub">Creator Edition</div><h3>' + p.name + '</h3>' +
        '<div class="ce-by">' + by + '</div>' +
        '<div class="price">$' + Number(p.price).toFixed(2).replace(/\\.00$/, '') + '</div></div></a>';
    }).join('') + '</div>';
  }).catch(function(){ /* the honest empty state stays */ });
})();
</script>
<script>
(function(){
  function pxTrack(n,p){if(window.px&&window.px.track)window.px.track(n,p||{})}
  document.addEventListener('click', function(e){
    var card = e.target.closest('.card[data-product-id]');
    if (!card) return;
    pxTrack('store_product_view', { product_id: card.getAttribute('data-product-id') });
  });
})();
</script>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
${breadcrumbScript([
  ['Home', `${SITE_ORIGIN}/`],
  ['The Reliquary', `${SITE_ORIGIN}/store/`],
  ['Merch', `${SITE_ORIGIN}${MERCH}/`],
  [meta.name, `${SITE_ORIGIN}${MERCH}/${id}/`],
])}
    ${footerHtml()}
</body></html>
`;
}

// ─── Product page ───
function renderProduct(id, kind, product) {
  const meta = templeMeta(id);
  const v = parseVariants(product);
  const placements = product.design.placements
    .map((pl) => {
      const assetName = {
        mascot: 'the deity',
        logomark: 'the temple seal',
        logolockup: 'the name lockup',
        compSticker: 'a triad of seals',
        compCanvas: 'the deity with corner seal',
        compTote: 'the lockup with mascot tag',
        compMug: 'seal-and-deity wrap',
        compNotebook: 'lockup with seal footer',
        wordmark: 'the PuniCodex wordmark',
        wordmarkSolid: 'the solid wordmark',
        emblem: 'the emblem',
        glyph: 'the glyph',
        lockupH: 'the horizontal lockup',
        lockupS: 'the stacked lockup',
        compPoster: 'wordmark over glyph',
      }[pl.asset] || pl.asset;
      const area = { front: 'front', back: 'back' }[pl.area] || pl.area;
      return `<li>${esc(pl.note)} — ${assetName}, ${area}</li>`;
    })
    .join('\n');

  const stageImg = stageImage(product, meta);
  const stageDims = imageDims(stageImg);
  const pageUrl = `${SITE_ORIGIN}${MERCH}/${id}/${kind}/`;

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    image: absUrl(stageImg),
    description: product.blurb,
    url: pageUrl,
    sku: String(product.printfulProductId || product.id),
    brand: { '@type': 'Brand', name: 'PuniCodex' },
    offers: {
      '@type': 'Offer',
      url: pageUrl,
      price: product.price.toFixed(2),
      priceCurrency: 'USD',
      // Rolling validity: Dec 31 of the year after the build year.
      priceValidUntil: `${new Date().getFullYear() + 1}-12-31`,
      itemCondition: 'https://schema.org/NewCondition',
      availability: 'https://schema.org/InStock',
    },
  };

  const colorBlock =
    v.colors.length > 1 || (v.colors.length > 0 && v.hasColorDimension)
      ? `<div class="opt-group"><div class="lbl">Colour</div><div class="opts" id="opts-color">${v.colors
          .map((c, i) => `<button class="opt${i === 0 ? ' active' : ''}" data-c="${esc(c)}">${esc(c)}</button>`)
          .join('')}</div></div>`
      : '';
  const sizeBlock =
    v.sizes.length > 1
      ? `<div class="opt-group"><div class="lbl">${v.sizes.some((s) => /iPhone|oz|″|cm|A\d/.test(s)) ? 'Option' : 'Size'}</div><div class="opts" id="opts-size">${v.sizes
          .map((s, i) => `<button class="opt${i === 0 ? ' active' : ''}" data-s="${esc(s)}">${esc(s)}</button>`)
          .join('')}</div></div>`
      : '';

  // Per-variant pricing: bake the slice of the catalog's variantPricing map
  // that this product can actually sell (its printfulVariants labels). The
  // page opens on "from $X" when the variant prices spread, and the client
  // swaps in the exact price as the customer picks a variant.
  const pricing = product.variantPricing || null;
  const pricedLabels = pricing ? Object.keys(pricing).filter((l) => v.labels.includes(l)) : [];
  let bakedPrices = null;
  let fromCents = null;
  if (pricedLabels.length) {
    bakedPrices = {};
    for (const l of pricedLabels) bakedPrices[l] = pricing[l];
    const cents = pricedLabels.map((l) => pricing[l]);
    if (Math.max(...cents) > Math.min(...cents)) fromCents = Math.min(...cents);
  }
  const colourNote =
    v.colors.length > 1
      ? `<p id="colour-note" style="color:var(--dim);font-size:.82rem;margin-top:.6rem">Shown in ${v.colors[0]} — the design prints the same on every colour.</p>`
      : '';

  // ── Configurator payload (js/store-configurator.js) ──
  // The mount point stays `hidden` without JS; the base colour/size buttons
  // remain the no-JS purchase path. JSON is `<`-escaped so no src can break
  // out of the script element.
  // compositeColor: the garment colour the fleet photo actually shows.
  // scripts/generate-printful-mockups.js renders tee/hoodie/crewneck/cap
  // composites on BLACK variants, so the configurator must preselect Black
  // (not colors[0]) or the first chip claims the photo shows a colour it
  // doesn't (the "first colour clicks show no change" bug).
  const productColors = product.colors || [];
  const compositeColor =
    ['tee', 'hoodie', 'crewneck', 'cap'].includes(kind) &&
    productColors.some((c) => c.name === 'Black')
      ? 'Black'
      : productColors.length === 1
        ? productColors[0].name
        : null;
  const cfgData = {
    productId: product.id,
    productName: product.name,
    kind,
    stageSrc: stageImg,
    baseMockup: product.baseMockup || null,
    hasMockup: Boolean(product.mockupImage),
    defaultArtwork: product.design.placements[0] ? product.design.placements[0].asset : null,
    compositeColor,
    artworks: product.artworks || [],
    colors: productColors,
    placement: product.placement || null,
    labels: v.labels,
  };
  // Framed-preview payload (canvas/print): the size options change the
  // product's shape, so the configurator renders the chosen art inside a
  // white proportioned face per size. Aspects parse from the variant labels
  // ("10″×10″", "30×40 cm"); the face rect is the kind's measured print zone.
  if (kind === 'canvas' || kind === 'print') {
    const sizeAspects = {};
    for (const label of v.labels) {
      const m = label.match(/(\d+(?:\.\d+)?)\s*(?:″|")?\s*[×x]\s*(\d+(?:\.\d+)?)/);
      if (m) {
        const w = Number(m[1]);
        const h = Number(m[2]);
        if (w > 0 && h > 0) sizeAspects[label] = Math.round((w / h) * 1000) / 1000;
      }
    }
    if (Object.keys(sizeAspects).length >= 2) cfgData.sizeAspects = sizeAspects;
    if (KIND_PLACEMENTS[kind]) cfgData.face = KIND_PLACEMENTS[kind].chest;
  }
  const cfgJson = JSON.stringify(cfgData).replace(/</g, '\\u003c');

  return `${head({
    title: `${product.name} | PUNICODEX Reliquary`,
    description: `${product.blurb} — ${product.name}, printed on demand. ${priceRange([product])} USD.`,
    path: `${MERCH}/${id}/${kind}/`,
    type: 'product',
    image: absUrl(stageImg),
    imageWidth: stageDims[0],
    imageHeight: stageDims[1],
    templeId: id === 'punicodex' ? null : id,
    templeActive: 'merch',
    css: `.pdp .stage{aspect-ratio:${stageDims[0]} / ${stageDims[1]}}`,
  })}
<link rel="stylesheet" href="/css/store-configurator.css?v=1">
<div class="wrap crumbs"><a href="${id === 'punicodex' ? '/store/' : `/store/${id}/`}">The Reliquary of ${esc(meta.name)}</a> · <a href="${MERCH}/${id}/">Merch</a> · <span style="color:var(--gold)">${esc(kindLabel(kind))}</span></div>
<div class="wrap pdp">
  <div><div class="stage"><img id="stage-img" src="${esc(stageImg)}" alt="${esc(product.name)}" width="${stageDims[0]}" height="${stageDims[1]}" fetchpriority="high" decoding="async"></div>${colourNote}</div>
  <div>
    <span class="pill">${esc(kindLabel(kind))}</span> <span class="pill">${esc(meta.name)}</span>
    <h1>${esc(product.name)}</h1>
    <p style="color:var(--dim)">${esc(product.blurb)}</p>
    <div class="price"${bakedPrices ? ' id="pdp-price"' : ''}>${fromCents ? `from ${money(fromCents / 100)}` : money(product.price)}</div>
    <div id="cfg-mount" hidden></div>
    <script type="application/json" id="cfg-data">${cfgJson}</script>
    ${colorBlock}
    ${sizeBlock}
    <div class="opt-group">
      <div class="lbl">Quantity</div>
      <div class="qty"><button type="button" id="q-down" aria-label="Decrease quantity">−</button><span id="q-val">1</span><button type="button" id="q-up" aria-label="Increase quantity">+</button></div>
    </div>
    <button class="buy" id="buy" data-product-id="${esc(product.id)}">Buy — printed for you</button>
    <p id="buy-error" role="alert" hidden style="margin-top:.8rem;color:#ffc0c0;font-size:.9rem;line-height:1.6"></p>
    <div class="story">
      <h3>The Design</h3>
      <ul>
${placements}
      </ul>
      <p style="color:var(--dim);font-size:.82rem;margin-top:1rem">Printed on demand — shipping included. Part of the <a href="${MERCH}/${id}/">${esc(meta.name)} collection</a> · <a href="${esc(meta.url)}">the temple itself</a>.</p>
    </div>
  </div>
</div>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
${breadcrumbScript([
  ['Home', `${SITE_ORIGIN}/`],
  ['The Reliquary', `${SITE_ORIGIN}/store/`],
  ['Merch', `${SITE_ORIGIN}${MERCH}/`],
  [meta.name, `${SITE_ORIGIN}${MERCH}/${id}/`],
  [product.name, pageUrl],
])}
<script>
(function(){
  function pxTrack(n,p){if(window.px&&window.px.track)window.px.track(n,p||{})}
  var colors = Array.prototype.slice.call(document.querySelectorAll('#opts-color .opt'));
  var sizes = Array.prototype.slice.call(document.querySelectorAll('#opts-size .opt'));
  var qtyEl = document.getElementById('q-val');
  var qty = 1;
  var PRODUCT_ID = ${JSON.stringify(product.id)};
  function pick(list, el){ list.forEach(function(x){ x.classList.remove('active'); }); el.classList.add('active'); }
  colors.forEach(function(b){ b.addEventListener('click', function(){ pick(colors, b); updatePrice(); }); });
  sizes.forEach(function(b){ b.addEventListener('click', function(){ pick(sizes, b); updatePrice(); }); });
  document.getElementById('q-down').addEventListener('click', function(){ qty = Math.max(1, qty - 1); qtyEl.textContent = qty; });
  document.getElementById('q-up').addEventListener('click', function(){ qty = Math.min(5, qty + 1); qtyEl.textContent = qty; });
  var LABELS = ${JSON.stringify(v.labels)};
  function currentLabel(){
    var c = document.querySelector('#opts-color .opt.active');
    var s = document.querySelector('#opts-size .opt.active');
    var color = c ? c.getAttribute('data-c') : null;
    var size = s ? s.getAttribute('data-s') : (LABELS[0] || 'One size');
    if (color && LABELS.indexOf(color + ' / ' + size) !== -1) return color + ' / ' + size;
    if (color && LABELS.indexOf(color) !== -1) return color;
    if (LABELS.indexOf(size) !== -1) return size;
    return LABELS[0];
  }
  var PRICES = ${bakedPrices ? JSON.stringify(bakedPrices) : 'null'};
  var FLAT_PRICE = ${JSON.stringify(money(product.price))};
  function updatePrice(){
    var el = document.getElementById('pdp-price');
    if (!PRICES || !el) return;
    var cents = PRICES[currentLabel()];
    el.textContent = cents ? '$' + (cents / 100).toFixed(2) : FLAT_PRICE;
  }
  function currentPriceDollars(){
    if (PRICES && PRICES[currentLabel()]) return PRICES[currentLabel()] / 100;
    var m = FLAT_PRICE.match(/[\d.]+/);
    return m ? parseFloat(m[0]) : 0;
  }
  pxTrack('store_product_view', { product_id: PRODUCT_ID });
  var buy = document.getElementById('buy');
  buy.addEventListener('click', async function(){
    var amount = currentPriceDollars() * qty;
    pxTrack('store_cart_add', { product_id: PRODUCT_ID, quantity: qty });
    pxTrack('store_checkout_init', { amount: amount, currency: 'USD' });
    buy.disabled = true;
    buy.textContent = 'Opening checkout…';
    document.getElementById('buy-error').hidden = true;
    try {
      var res = await fetch('/api/store/checkout/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productId: ${JSON.stringify(product.id)},
          variantLabel: currentLabel(),
          quantity: qty,
          artworkKey: window.storeConfigurator ? window.storeConfigurator.selection.artworkKey : undefined
        })
      });
      var json = await res.json().catch(function(){ return {}; });
      if (!res.ok) throw new Error(json.error || 'Checkout could not be started. Please try again.');
      if (!json.sessionUrl) throw new Error('Checkout returned an invalid response. Please try again.');
      window.location.href = json.sessionUrl;
    } catch (err) {
      buy.disabled = false;
      buy.textContent = 'Buy — printed for you';
      var error = document.getElementById('buy-error');
      error.hidden = false;
      error.textContent = err.message + ' Your selection is still here, and no payment has been taken.';
    }
  });
})();
</script>
<script src="/js/store-configurator.js?v=1" defer></script>
    ${footerHtml()}
</body></html>
`;
}

function normalizePins(html) {
  // The generator emits ?v=1 placeholders for content-addressed assets.
  // The stamp script replaces them with short hashes. Ignore those pins when
  // deciding whether a page needs rewriting so generator + stamper are stable.
  return html.replace(/\?v=[A-Za-z0-9_-]+/g, '?v=1');
}

function writeIfChanged(file, content) {
  if (fs.existsSync(file) && normalizePins(fs.readFileSync(file, 'utf8')) === normalizePins(content)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileWithRetry(file, content);
  return true;
}

// ── Store policy pages (shipping + returns) ──
// Merchant Center and checkout providers require these URLs to exist on the
// domain; they ship under the store chrome so nav/footer stay canonical.
function renderPolicyPage({ title, description, path: pagePath, heading, sections }) {
  return `${head({
    title: `${title} | PUNICODEX Reliquary`,
    description,
    path: pagePath,
  })}
<div class="wrap crumbs"><a href="/store/">The Reliquary</a> · <span style="color:var(--gold)">${esc(title)}</span></div>
<div class="wrap" style="max-width:760px;padding-bottom:4rem">
  <h1 style="margin-bottom:.4rem">${esc(heading)}</h1>
  ${sections
    .map(
      (s) => `<h2 style="margin-top:2rem;font-size:1.2rem">${esc(s.heading)}</h2>
  ${s.body
    .map(
      (para) =>
        `<p style="color:var(--dim);line-height:1.7;margin:.6rem 0">${para
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')}</p>`
    )
    .join('\n  ')}`
    )
    .join('\n  ')}
  <p style="color:var(--dim);line-height:1.7;margin-top:2rem">Questions about an order? <a href="/contact/">Contact the Reliquary</a> — include your order number (SO-…) and we will sort it out.</p>
</div>
    ${footerHtml()}
</body></html>
`;
}

const POLICY_PAGES = [
  {
    dir: 'shipping',
    title: 'Shipping Policy',
    description:
      'How PUNICODEX Reliquary orders are produced and delivered: made to order, fulfilled by our print partner, shipped with tracking — shipping included in the price.',
    heading: 'Shipping Policy',
    sections: [
      {
        heading: 'Made to order',
        body: [
          'Every Reliquary piece is printed or embroidered only after you order it — nothing sits in a warehouse. Production typically takes 2–5 business days before the piece ships.',
          'Creator Edition pieces (marked as such) are prepared by our studio and may take a little longer; the order confirmation email tells you which path your order is on.',
        ],
      },
      {
        heading: 'Delivery & cost',
        body: [
          'Shipping is included in the price you see — there is no separate shipping charge at checkout. We deliver through our print partner’s carrier network (postal and courier services, depending on destination) to Australia, Canada, France, Germany, New Zealand, the United Kingdom, and the United States.',
          'After your order ships you receive a tracking link by email. Delivery estimates after production are typically 3–8 business days for North America and Oceania, and 5–10 business days for Europe — customs processing can add time outside our control.',
        ],
      },
      {
        heading: 'Tracking & delays',
        body: [
          'If a tracking link stops moving or a delivery estimate passes, contact us with your order number and we will investigate with the carrier. Orders lost in transit are reprinted or refunded.',
        ],
      },
    ],
  },
  {
    dir: 'returns',
    title: 'Returns & Refunds Policy',
    description:
      'PUNICODEX Reliquary returns policy: misprinted, damaged or wrong items are reprinted or refunded free of charge; change-of-mind returns for unworn apparel.',
    heading: 'Returns & Refunds Policy',
    sections: [
      {
        heading: 'Misprints, damage & wrong items',
        body: [
          'If your order arrives misprinted, damaged, or not the piece you ordered, contact us within 30 days of delivery with your order number and a photo of the item. We reprint and reship it free of charge, or refund you in full — your choice.',
          'Because every piece is made to order, we do not ask you to return a defective item in most cases; if a return is needed we provide a prepaid label.',
        ],
      },
      {
        heading: 'Change-of-mind returns',
        body: [
          'Unworn, unwashed apparel may be returned within 30 days of delivery for a refund of the item price. Return shipping is at your cost unless the item is defective. Start the return via the contact page with your order number.',
          'For hygiene and made-to-order reasons, drinkware, stickers, prints that are not damaged, and Creator Edition pieces are final sale unless they arrive defective or incorrect.',
        ],
      },
      {
        heading: 'Refunds',
        body: [
          'Approved refunds are issued to your original payment method within 5–10 business days of approval, depending on your bank.',
          'If an order never arrives and tracking confirms it is lost, you choose a free reprint or a full refund.',
        ],
      },
    ],
  },
];

function main() {
  const colls = collections();
  let written = 0;
  // Phase B Reliquary: /store/ is the department entrance; the merch tree
  // lives under /store/merch/ and the art department at /store/art/.
  written += writeIfChanged(path.join(ROOT, 'store', 'index.html'), renderEntrance(colls)) ? 1 : 0;
  written += writeIfChanged(path.join(ROOT, 'store', 'art', 'index.html'), renderArtDepartment()) ? 1 : 0;
  written += writeIfChanged(
    path.join(ROOT, 'store', 'art', 'galleries', 'index.html'),
    renderArtGalleries()
  )
    ? 1
    : 0;
  written += writeIfChanged(
    path.join(ROOT, 'store', 'merch', 'index.html'),
    renderMerchIndex(colls)
  )
    ? 1
    : 0;
  for (const policy of POLICY_PAGES) {
    written += writeIfChanged(
      path.join(ROOT, 'store', policy.dir, 'index.html'),
      renderPolicyPage({
        title: policy.title,
        description: policy.description,
        path: `/store/${policy.dir}/`,
        heading: policy.heading,
        sections: policy.sections,
      })
    )
      ? 1
      : 0;
  }
  for (const [id, products] of colls) {
    if (ARCHETYPES.some((archetype) => archetype.id === id && archetype.built)) {
      written += writeIfChanged(
        path.join(ROOT, 'store', id, 'index.html'),
        renderEntrance(colls, id)
      )
        ? 1
        : 0;
    }
    written += writeIfChanged(
      path.join(ROOT, 'store', 'merch', id, 'index.html'),
      renderCollection(id, products)
    )
      ? 1
      : 0;
    for (const p of products) {
      const kind = p.id.split('-').pop();
      written += writeIfChanged(
        path.join(ROOT, 'store', 'merch', id, kind, 'index.html'),
        renderProduct(id, kind, p)
      )
        ? 1
        : 0;
    }
  }
  console.log(`Store pages: ${written} written (${colls.size} collections, ${CATALOG.count} products).`);
}

if (require.main === module) main();

module.exports = { parseVariants };
