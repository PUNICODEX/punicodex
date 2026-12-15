const Database = require('better-sqlite3');
const path = require('node:path');
const operational = require('./operational');

const PATRONAGE_STUDIO_SCHEMA = `
  CREATE TABLE IF NOT EXISTS patronage_plans (
    id TEXT PRIMARY KEY,
    public_id TEXT UNIQUE NOT NULL,
    account_id TEXT NOT NULL,
    email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    title TEXT,
    message TEXT,
    social_platform TEXT,
    social_url TEXT,
    amount_cents INTEGER NOT NULL DEFAULT 500,
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active','completed','cancelled')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_patronage_plans_account ON patronage_plans(account_id, created_at);

  CREATE TABLE IF NOT EXISTS patronage_plan_items (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    temple_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    patron_id INTEGER,
    stripe_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending_checkout'
      CHECK (status IN ('pending_checkout','checkout_open','active','cancelled')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(plan_id, temple_id),
    UNIQUE(plan_id, position),
    FOREIGN KEY (plan_id) REFERENCES patronage_plans(id)
  );
  CREATE INDEX IF NOT EXISTS idx_patronage_items_plan ON patronage_plan_items(plan_id, position);
  CREATE INDEX IF NOT EXISTS idx_patronage_items_patron ON patronage_plan_items(patron_id);
`;

const PG_SCHEMA = PATRONAGE_STUDIO_SCHEMA.replace(/DATETIME/g, 'TIMESTAMPTZ');

function migrate(db) {
  db.exec(PATRONAGE_STUDIO_SCHEMA);
}

async function migratePostgres(helpers = operational) {
  if (!helpers.isPostgres()) return;
  await helpers.exec(PG_SCHEMA);
}

function runStandalone() {
  const dbPath = process.env.PUNICODEX_TEST_DB_PATH || path.join(__dirname, 'punicodex.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  db.close();
  console.log('Patronage studio migration complete.');
}

if (require.main === module) runStandalone();

module.exports = { migrate, migratePostgres, PATRONAGE_STUDIO_SCHEMA, PG_SCHEMA };
