#!/usr/bin/env node
/**
 * Bake the founder-project sponsorship creatives (SVG → WebP) into
 * assets/founder-sponsorships/. Static, committed outputs serve from the CDN
 * on both SQLite and Postgres without runtime Blob or sharp dependencies.
 *
 * Usage: node scripts/bake-founder-creatives.js
 */
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { FOUNDER_PLACEMENTS } = require('../platform/db/founder-sponsorships');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'assets', 'founder-sponsorships');

const FONT_STACKS = {
  serif: "Georgia, 'Times New Roman', 'Liberation Serif', serif",
  sans: "'Trebuchet MS', 'Segoe UI', Arial, 'Liberation Sans', sans-serif",
  mono: "Consolas, 'Courier New', 'Liberation Mono', monospace",
};

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stars(seed, width, height, count, color) {
  let s = seed;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  let out = '';
  for (let i = 0; i < count; i++) {
    const cx = Math.floor(rand() * width);
    const cy = Math.floor(rand() * height);
    const r = (0.6 + rand() * 1.6).toFixed(2);
    const o = (0.2 + rand() * 0.65).toFixed(2);
    out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" opacity="${o}"/>`;
  }
  return out;
}

function motif(key, x, y, w, h, p) {
  switch (key) {
    case 'moon':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2})">
          <circle r="118" fill="none" stroke="${p.accent}" stroke-opacity="0.22" stroke-width="1"/>
          <circle r="148" fill="none" stroke="${p.accent}" stroke-opacity="0.12" stroke-width="1" stroke-dasharray="3 8"/>
          <ellipse rx="160" ry="46" fill="none" stroke="${p.accent}" stroke-opacity="0.45" stroke-width="1.2" transform="rotate(-22)"/>
          <circle cx="138" cy="-52" r="6" fill="${p.accent}"/>
          <path d="M 32,-86 A 88,88 0 1,0 32,86 A 70,70 0 1,1 32,-86 Z" fill="${p.accent}" opacity="0.92"/>
          <circle cx="-34" cy="-18" r="9" fill="${p.bg}" opacity="0.12"/>
          <circle cx="-18" cy="28" r="5" fill="${p.bg}" opacity="0.1"/>
        </g>`;
    case 'primordial':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2})" stroke="${p.accent}" fill="none">
          <circle r="118" stroke-opacity="0.16" stroke-dasharray="2 7"/>
          <path d="M 0,-64 V -18 M -42,-64 H 42" stroke-width="7" stroke-linecap="round"/>
          <ellipse cx="0" cy="-98" rx="30" ry="36" stroke-width="7"/>
          <path d="M -72,-64 H 72" stroke-width="3" stroke-opacity="0.5"/>
          <circle cy="-152" r="16" fill="${p.accent}" fill-opacity="0.85" stroke="none"/>
          <path d="M -90,96 H 90 M -60,108 H 60" stroke-opacity="0.4" stroke-width="1.5"/>
        </g>`;
    case 'signal':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2})">
          <circle cx="-86" cy="0" r="16" fill="${p.accent}"/>
          <circle cx="86" cy="0" r="16" fill="${p.ink}" opacity="0.85"/>
          <path d="M -66,-22 C -20,-84 20,-84 66,-22" fill="none" stroke="${p.accent}" stroke-width="3" stroke-linecap="round"/>
          <path d="M -66,22 C -20,84 20,84 66,22" fill="none" stroke="${p.ink}" stroke-opacity="0.65" stroke-width="3" stroke-linecap="round"/>
          <circle cx="0" cy="-66" r="5" fill="${p.ink}"/>
          <circle cx="0" cy="66" r="5" fill="${p.accent}"/>
          <circle cx="-86" cy="0" r="42" fill="none" stroke="${p.accent}" stroke-opacity="0.25"/>
          <circle cx="-86" cy="0" r="68" fill="none" stroke="${p.accent}" stroke-opacity="0.1"/>
          <circle cx="86" cy="0" r="42" fill="none" stroke="${p.ink}" stroke-opacity="0.18"/>
        </g>`;
    case 'terminal':
      return `
        <g transform="translate(${w - 110}, 74)">
          <rect x="-72" y="-28" width="144" height="56" rx="28" fill="${p.accent}" fill-opacity="0.1" stroke="${p.accent}" stroke-opacity="0.45"/>
          <circle cx="-48" cy="0" r="6" fill="${p.accent}"/>
          <text x="-32" y="5" font-family="${FONT_STACKS.mono}" font-size="14" font-weight="700" fill="${p.accent}">ARMED</text>
        </g>`;
    case 'grid':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2})" stroke="${p.accent}" fill="none">
          <rect x="-110" y="-110" width="220" height="220" stroke-opacity="0.35"/>
          <rect x="-72" y="-72" width="144" height="144" stroke-opacity="0.55"/>
          <rect x="-34" y="-34" width="68" height="68" stroke-opacity="0.85" fill="${p.accent}" fill-opacity="0.08"/>
          <path d="M -140,0 H 140 M 0,-140 V 140" stroke-opacity="0.2"/>
          <circle r="5" fill="${p.accent}" stroke="none"/>
        </g>`;
    case 'stickers':
      return `
        <g transform="translate(${w / 2}, 118)">
          <g transform="translate(-112,-8) rotate(-14)">
            <path d="M 0,-52 L 62,36 L -62,36 Z" fill="#4ecdc4" stroke="#ffffff" stroke-width="10" stroke-linejoin="round"/>
          </g>
          <g transform="translate(110,-14) rotate(12)">
            <rect x="-48" y="-48" width="96" height="96" rx="24" fill="#a78bfa" stroke="#ffffff" stroke-width="10"/>
            <circle cx="-16" cy="-8" r="7" fill="#1d1830"/><circle cx="16" cy="-8" r="7" fill="#1d1830"/>
            <path d="M -18,16 Q 0,30 18,16" fill="none" stroke="#1d1830" stroke-width="6" stroke-linecap="round"/>
          </g>
          <g transform="translate(0,6) rotate(-4)">
            <path d="M 0,-58 C 34,-58 58,-32 58,0 C 58,34 30,58 0,58 C -32,58 -58,32 -58,0 C -58,-32 -34,-58 0,-58 Z" fill="${p.accent}" stroke="#ffffff" stroke-width="10"/>
            <path d="M -16,-6 L -4,8 L 22,-20" fill="none" stroke="#ffffff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
          </g>
        </g>`;
    case 'botanical':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2})">
          <path d="M 0,-116 C 62,-74 62,10 0,52 C -62,10 -62,-74 0,-116 Z" fill="${p.accent}" fill-opacity="0.22" stroke="${p.accent}" stroke-width="2"/>
          <path d="M 0,-116 V 52 M 0,-62 L 30,-38 M 0,-28 L -30,-4 M 0,8 L 24,26" stroke="${p.accent}" stroke-width="1.6" fill="none"/>
          <path d="M -118,92 C -80,30 -30,36 -6,96 Z" fill="#4d6b52" opacity="0.85"/>
          <path d="M 118,92 C 80,30 30,36 6,96 Z" fill="#6e8462" opacity="0.75"/>
          <path d="M -22,120 L 0,66 L 22,120 Z" fill="#ffffff" opacity="0.65" stroke="${p.accent}" stroke-width="1.5"/>
        </g>`;
    case 'shield':
      return `
        <g transform="translate(${w / 2}, 126)">
          <path d="M 0,-72 L 66,-44 V 8 C 66,50 32,78 0,92 C -32,78 -66,50 -66,8 V -44 Z" fill="${p.accent}" fill-opacity="0.14" stroke="${p.accent}" stroke-width="2.5"/>
          <path d="M 0,-50 L 46,-30 V 6 C 46,34 24,56 0,68 C -24,56 -46,34 -46,6 V -30 Z" fill="none" stroke="${p.accent}" stroke-opacity="0.45"/>
          <path d="M -20,4 L -6,18 L 24,-14" fill="none" stroke="${p.ink}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
        </g>`;
    case 'crescent':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2})">
          <path d="M 30,-96 A 98,98 0 1,0 30,96 A 78,78 0 1,1 30,-96 Z" fill="${p.accent}" opacity="0.85"/>
          <path d="M -150,108 C -90,54 -30,54 30,108 M -60,108 C 0,54 60,54 120,108" fill="none" stroke="#7c8b6a" stroke-width="3" stroke-linecap="round"/>
          <circle cx="-118" cy="-64" r="3.5" fill="${p.accent}"/>
          <circle cx="104" cy="-82" r="4.5" fill="${p.accent}"/>
          <circle cx="132" cy="-20" r="2.8" fill="${p.accent}"/>
        </g>`;
    case 'ghouls':
      return `
        <g transform="translate(${x + w / 2}, ${y + h / 2 + 12})">
          <g transform="translate(-88, 12) scale(0.72)" opacity="0.65">
            <path d="M -46,60 V -12 A 46,46 0 0,1 46,-12 V 60 L 30,48 L 15,60 L 0,48 L -15,60 L -30,48 Z" fill="#a855f7"/>
            <circle cx="-16" cy="-8" r="6" fill="#0c0614"/><circle cx="16" cy="-8" r="6" fill="#0c0614"/>
          </g>
          <g transform="translate(92, 16) scale(0.68)" opacity="0.55">
            <path d="M -46,60 V -12 A 46,46 0 0,1 46,-12 V 60 L 30,48 L 15,60 L 0,48 L -15,60 L -30,48 Z" fill="#38bdf8"/>
            <circle cx="-16" cy="-8" r="6" fill="#0c0614"/><circle cx="16" cy="-8" r="6" fill="#0c0614"/>
          </g>
          <path d="M -60,88 V -18 A 60,60 0 0,1 60,-18 V 88 L 40,72 L 20,88 L 0,72 L -20,88 L -40,72 Z" fill="${p.accent}"/>
          <ellipse cx="-21" cy="-12" rx="9" ry="12" fill="#0c0614"/>
          <ellipse cx="21" cy="-12" rx="9" ry="12" fill="#0c0614"/>
          <path d="M -14,18 Q 0,28 14,18" fill="none" stroke="#0c0614" stroke-width="5" stroke-linecap="round"/>
        </g>`;
    default:
      return '';
  }
}

function renderBanner(entry, index) {
  const { palette: p, font, eyebrow, headline, subline, cta, motif: m } = entry.creative;
  const family = FONT_STACKS[font];
  const baseSize = font === 'serif' ? 54 : 50;
  const headlineSize = headline.length > 32 ? baseSize - 10 : baseSize;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="400" viewBox="0 0 1200 400">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${p.bg}"/>
        <stop offset="100%" stop-color="${p.bg2}"/>
      </linearGradient>
    </defs>
    <rect width="1200" height="400" fill="url(#bg)"/>
    ${m === 'moon' ? stars(index + 11, 1200, 400, 70, '#ffffff') : ''}
    ${m === 'terminal' || m === 'grid' ? `<path d="M0 400 L 420 0 H 780 L 360 400 Z" fill="${p.accent}" opacity="0.03"/>` : ''}
    ${m === 'botanical' || m === 'crescent' ? `<circle cx="1020" cy="200" r="310" fill="${p.accent}" opacity="0.06"/>` : ''}
    <rect x="10" y="10" width="1180" height="380" rx="14" fill="none" stroke="${p.accent}" stroke-opacity="0.28" stroke-width="1.5"/>
    <g transform="translate(68, 0)">
      <text x="0" y="92" font-family="${family}" font-size="17" font-weight="700" letter-spacing="4" fill="${p.accent}">${esc(eyebrow)}</text>
      <rect x="0" y="112" width="48" height="2" fill="${p.accent}" opacity="0.8"/>
      <text x="0" y="186" font-family="${family}" font-size="${headlineSize}" font-weight="700" fill="${p.ink}">${esc(headline)}</text>
      <text x="0" y="234" font-family="${family}" font-size="23" fill="${p.muted}">${esc(subline)}</text>
      <g transform="translate(0, 282)">
        <rect width="330" height="46" rx="23" fill="${p.accent}" fill-opacity="0.12" stroke="${p.accent}" stroke-opacity="0.6"/>
        <text x="165" y="29" text-anchor="middle" font-family="${family}" font-size="14" font-weight="700" letter-spacing="2" fill="${p.ink}">${esc(cta)} →</text>
      </g>
    </g>
    <g transform="translate(${headline.length >= 30 ? 70 : 0}, 0) scale(${headline.length > 32 ? 0.86 : 1})">
      ${motif(m, 830, 60, 320, 280, p)}
    </g>
  </svg>`;
}

function renderBox(entry) {
  const { palette: p, font, eyebrow, cta, motif: m } = entry.creative;
  const family = FONT_STACKS[font];
  const lines =
    entry.key === 'trojanstrike'
      ? ['How far would', 'an attacker get?']
      : entry.key === 'stickmecrazy'
        ? ['Stickers worth', 'sticking around.']
        : ['Protection first.', 'Evidence always.'];
  const sublines =
    entry.key === 'trojanstrike'
      ? ['Permissioned, rate-limited,', 'non-destructive testing.']
      : entry.key === 'stickmecrazy'
        ? ['Water-resistant designs.', '30-day misprint promise.']
        : ['A proposed statutory framework', 'to end domestic violence.'];
  const isDark = entry.key !== 'stickmecrazy';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${p.bg}"/>
        <stop offset="100%" stop-color="${p.bg2}"/>
      </linearGradient>
    </defs>
    <rect width="600" height="600" fill="url(#bg)"/>
    ${m === 'terminal' ? stars(42, 600, 600, 35, '#4ade80') : ''}
    <rect x="12" y="12" width="576" height="576" rx="16" fill="none" stroke="${p.accent}" stroke-opacity="0.3" stroke-width="1.5"/>
    <g transform="translate(0, ${isDark ? -14 : 4}) scale(0.86) translate(49, 0)">
      ${motif(m, 0, 0, 600, 260, p)}
    </g>
    <g transform="translate(48, 0)">
      <text x="0" y="228" font-family="${family}" font-size="15" font-weight="700" letter-spacing="3.5" fill="${p.accent}">${esc(eyebrow)}</text>
      ${lines
        .map(
          (line, i) =>
            `<text x="0" y="${292 + i * 48}" font-family="${family}" font-size="39" font-weight="700" fill="${p.ink}">${esc(line)}</text>`
        )
        .join('')}
      ${sublines
        .map(
          (line, i) =>
            `<text x="0" y="${394 + i * 27}" font-family="${family}" font-size="19" fill="${p.muted}">${esc(line)}</text>`
        )
        .join('')}
      <g transform="translate(0, 478)">
        <rect width="290" height="42" rx="21" fill="${p.accent}" fill-opacity="${isDark ? 0.12 : 0.92}" stroke="${p.accent}" stroke-opacity="0.6"/>
        <text x="145" y="27" text-anchor="middle" font-family="${family}" font-size="13" font-weight="700" letter-spacing="1.5" fill="${isDark ? p.ink : '#ffffff'}">${esc(cta)}</text>
      </g>
    </g>
  </svg>`;
}

async function bake() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const written = [];
  for (let i = 0; i < FOUNDER_PLACEMENTS.length; i++) {
    const entry = FOUNDER_PLACEMENTS[i];
    const svg =
      entry.creative.layout === 'box' ? renderBox(entry, i) : renderBanner(entry, i);
    const filename = `${entry.key}.webp`;
    await sharp(Buffer.from(svg))
      .resize(entry.creative.layout === 'box' ? 600 : 1200, entry.creative.layout === 'box' ? 600 : 400)
      .webp({ quality: 90, effort: 5 })
      .toFile(path.join(OUT_DIR, filename));
    written.push(`/assets/founder-sponsorships/${filename}`);
  }
  console.log(`Baked ${written.length} founder creatives into assets/founder-sponsorships/`);
  return written;
}

if (require.main === module) {
  bake().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { bake };
