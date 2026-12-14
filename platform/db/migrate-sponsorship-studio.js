const Database = require('better-sqlite3');
const path = require('node:path');
const operational = require('./operational');

const SPONSORSHIP_STUDIO_SCHEMA = `
  CREATE TABLE IF NOT EXISTS sponsorship_requests (
    id TEXT PRIMARY KEY,
    public_id TEXT UNIQUE NOT NULL,
    account_id TEXT NOT NULL,
    business_name TEXT NOT NULL,
    website_url TEXT,
    industry TEXT,
    brief TEXT,
    keywords TEXT NOT NULL DEFAULT '[]',
    pricing_preference TEXT NOT NULL DEFAULT 'complimentary'
      CHECK (pricing_preference IN ('complimentary','price_on_request')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','partially_approved','approved','awaiting_payment','rejected')),
    commercial_model TEXT NOT NULL DEFAULT 'complimentary'
      CHECK (commercial_model IN ('complimentary','quoted')),
    monthly_price_cents INTEGER,
    setup_fee_cents INTEGER NOT NULL DEFAULT 0,
    term_months INTEGER NOT NULL DEFAULT 12 CHECK (term_months IN (1,12)),
    terms_note TEXT,
    traffic_threshold INTEGER,
    traffic_evidence TEXT,
    reviewer_note TEXT,
    reviewed_by INTEGER,
    reviewed_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_sponsorship_requests_account ON sponsorship_requests(account_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_sponsorship_requests_status ON sponsorship_requests(status, created_at);

  CREATE TABLE IF NOT EXISTS sponsorship_request_items (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    temple_id TEXT NOT NULL,
    slot_id INTEGER NOT NULL,
    match_score INTEGER NOT NULL DEFAULT 0,
    rationale TEXT NOT NULL DEFAULT '[]',
    custom_heading TEXT,
    custom_subtitle TEXT,
    creative_path TEXT,
    creative_original_name TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','approved','awaiting_payment','rejected')),
    booking_id INTEGER,
    reviewer_note TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(request_id, slot_id),
    FOREIGN KEY (request_id) REFERENCES sponsorship_requests(id)
  );
  CREATE INDEX IF NOT EXISTS idx_sponsorship_items_request ON sponsorship_request_items(request_id, status);
  CREATE INDEX IF NOT EXISTS idx_sponsorship_items_booking ON sponsorship_request_items(booking_id);
`;

const PG_SCHEMA = SPONSORSHIP_STUDIO_SCHEMA.replace(/DATETIME/g, 'TIMESTAMPTZ');

function migrate(db) {
  db.exec(SPONSORSHIP_STUDIO_SCHEMA);
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(bookings)')
      .all()
      .map((row) => row.name)
  );
  const additions = {
    sponsorship_request_item_id: 'TEXT',
    pricing_model: "TEXT NOT NULL DEFAULT 'standard'",
    quoted_amount_cents: 'INTEGER',
    commercial_terms: 'TEXT',
  };
  for (const [name, definition] of Object.entries(additions)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE bookings ADD COLUMN ${name} ${definition}`);
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_bookings_sponsorship_item ON bookings(sponsorship_request_item_id)'
  );
}

async function migratePostgres(helpers = operational) {
  if (!helpers.isPostgres()) return;
  await helpers.exec(PG_SCHEMA);
  await helpers.exec(`
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS sponsorship_request_item_id TEXT;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pricing_model TEXT NOT NULL DEFAULT 'standard';
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS quoted_amount_cents INTEGER;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS commercial_terms TEXT;
    CREATE INDEX IF NOT EXISTS idx_bookings_sponsorship_item ON bookings(sponsorship_request_item_id);
  `);
}

function runStandalone() {
  const dbPath = process.env.PUNICODEX_TEST_DB_PATH || path.join(__dirname, 'punicodex.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  db.close();
  console.log('Sponsorship studio migration complete.');
}

if (require.main === module) runStandalone();

module.exports = { migrate, migratePostgres, SPONSORSHIP_STUDIO_SCHEMA, PG_SCHEMA };
