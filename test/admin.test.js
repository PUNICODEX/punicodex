/**
 * Admin Authentication & Stats Tests
 */

const assert = require('node:assert');
const Database = require('better-sqlite3');
const http = require('node:http');
const { URL } = require('node:url');

process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test-admin-password-for-ci';

const { prepareTestDb, getTestDbPath } = require('./helpers/test-db.js');
prepareTestDb(__filename);

const {
  login,
  validateAdminToken,
  revokeToken,
  getBookingStats,
  getRevenueStats,
  hashToken,
} = require('../platform/api/admin.js');
const { migrateThreatFeed } = require('../platform/api/authenticity-threat-feed.js');

migrateThreatFeed();

function invoke(handler, method, url, options = {}) {
  return new Promise((resolve) => {
    const parsed = new URL(url, 'http://localhost');
    const req = new http.IncomingMessage(null);
    req.method = method;
    req.url = url;
    req.headers = options.headers || {};
    req.body = options.body || null;
    req.query = Object.fromEntries(parsed.searchParams);
    req.params = options.params || {};

    const res = new http.ServerResponse(req);
    let statusCode = 200;
    let responseBody = null;
    let ended = false;

    res.setHeader = () => {};
    res.status = (code) => {
      statusCode = code;
      return res;
    };
    res.json = (data) => {
      responseBody = data;
      if (!ended) {
        ended = true;
        resolve({ status: statusCode, body: responseBody });
      }
    };
    res.send = (data) => {
      responseBody = data;
      if (!ended) {
        ended = true;
        resolve({ status: statusCode, body: responseBody });
      }
    };
    res.end = () => {
      if (!ended) {
        ended = true;
        resolve({ status: statusCode, body: responseBody });
      }
    };

    handler(req, res);
  });
}

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

async function run() {
  console.log('\n▸ Admin Tests\n');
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
  console.log(`\nAdmin: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

test('login fails without configured password', async () => {
  const original = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;
  const result = await login('anything');
  assert.strictEqual(result.success, false);
  process.env.ADMIN_PASSWORD = original;
});

test('login rejects wrong password', async () => {
  const result = await login('definitely-wrong');
  assert.strictEqual(result.success, false);
  assert.ok(result.error);
});

test('login succeeds and returns a token', async () => {
  const result = await login(process.env.ADMIN_PASSWORD);
  assert.strictEqual(result.success, true);
  assert.ok(result.token);
  assert.strictEqual(result.token.length, 64);
  assert.strictEqual(await validateAdminToken(result.token), true);
});

test('validateAdminToken rejects unknown tokens', async () => {
  assert.strictEqual(await validateAdminToken('not-a-real-token'), false);
  assert.strictEqual(await validateAdminToken(''), false);
  assert.strictEqual(await validateAdminToken(null), false);
});

test('revokeToken invalidates a session', async () => {
  const { token } = await login(process.env.ADMIN_PASSWORD);
  assert.strictEqual(await validateAdminToken(token), true);
  await revokeToken(token);
  assert.strictEqual(await validateAdminToken(token), false);
});

test('expired tokens are rejected', async () => {
  const { token } = await login(process.env.ADMIN_PASSWORD);
  const db = new Database(getTestDbPath(__filename));
  db.prepare(
    "UPDATE admin_sessions SET expires_at = datetime('now', '-1 day') WHERE token = ?"
  ).run(hashToken(token));
  db.close();
  assert.strictEqual(await validateAdminToken(token), false);
});

test('getBookingStats returns zeroed defaults', async () => {
  const empty = await getBookingStats('nonexistent-temple');
  assert.strictEqual(empty.totalLive, 0);
  assert.strictEqual(empty.totalPending, 0);
  assert.strictEqual(empty.revenueCents, 0);

  const stats = await getBookingStats();
  const db = new Database(getTestDbPath(__filename), { readonly: true });
  const expectedLive = db
    .prepare("SELECT COUNT(*) AS c FROM bookings WHERE status = 'live'")
    .get().c;
  db.close();
  assert.strictEqual(typeof stats.totalLive, 'number');
  assert.strictEqual(typeof stats.totalPending, 'number');
  assert.strictEqual(typeof stats.revenueCents, 'number');
  assert.strictEqual(stats.totalLive, expectedLive);
});

test('getBookingStats filters by site slug', async () => {
  const stats = await getBookingStats('nike');
  assert.strictEqual(typeof stats.totalLive, 'number');
});

test('getRevenueStats returns daily series', async () => {
  const stats = await getRevenueStats(7);
  assert.strictEqual(stats.days, 7);
  assert.strictEqual(stats.daily.length, 7);
  assert.strictEqual(typeof stats.totalRevenueCents, 'number');
  assert.ok(/^\d+\.\d{2}$/.test(stats.totalRevenueDollars));
});

test('admin threat feed endpoints require authentication', async () => {
  const listSpoofs = require('../platform/api-handlers/admin/authenticity/spoofs/index.js');
  const { status, body } = await invoke(listSpoofs, 'GET', '/api/admin/authenticity/spoofs');
  assert.strictEqual(status, 401);
  assert.strictEqual(body.error, 'Unauthorized');
});

test('admin can list unreviewed spoofs', async () => {
  const { token } = await login(process.env.ADMIN_PASSWORD);
  const listSpoofs = require('../platform/api-handlers/admin/authenticity/spoofs/index.js');
  const { status, body } = await invoke(listSpoofs, 'GET', '/api/admin/authenticity/spoofs', {
    headers: { 'x-admin-token': token },
  });
  assert.strictEqual(status, 200);
  assert.strictEqual(body.success, true);
  assert.ok(Array.isArray(body.items));
});

test('admin can review a spoof', async () => {
  const { recordDiscoveredSpoof } = require('../platform/api/authenticity-threat-feed.js');
  const spoof = recordDiscoveredSpoof({
    input: 'admin-test-spoof.example.com',
    inputType: 'domain',
    verdict: 'lookalike-domain',
    severity: 'high',
    discoverySource: 'manual',
    confidence: 0.9,
  });

  const { token } = await login(process.env.ADMIN_PASSWORD);
  const reviewHandler = require('../platform/api-handlers/admin/authenticity/spoofs/[id]/review/index.js');
  const { status, body } = await invoke(
    reviewHandler,
    'POST',
    `/api/admin/authenticity/spoofs/${spoof.id}/review`,
    {
      headers: { 'x-admin-token': token },
      params: { id: String(spoof.id) },
      body: { decision: 'false-positive' },
    }
  );
  assert.strictEqual(status, 200);
  assert.strictEqual(body.success, true);
  assert.strictEqual(body.spoof.reviewer_decision, 'false-positive');
});

run();
