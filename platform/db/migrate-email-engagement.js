const { run, isPostgres } = require('./operational');
const migrateNewsletter = require('./migrate-newsletter');

function addColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function migrate(db) {
  migrateNewsletter(db);
  addColumn(db, 'newsletter_subscribers', 'unsubscribed_at', 'TEXT');
  addColumn(db, 'newsletter_subscribers', 'updated_at', 'TEXT');
  addColumn(db, 'newsletter_subscribers', 'welcome_sent_at', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_campaigns (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'herald',
      title TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_text TEXT NOT NULL,
      release_url TEXT,
      status TEXT NOT NULL DEFAULT 'sending',
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS email_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(campaign_id, email),
      FOREIGN KEY (campaign_id) REFERENCES email_campaigns(id)
    );
    CREATE INDEX IF NOT EXISTS idx_email_deliveries_campaign_status ON email_deliveries(campaign_id, status);
    CREATE INDEX IF NOT EXISTS idx_newsletter_active ON newsletter_subscribers(confirmed, unsubscribed_at);
  `);
}

async function runMigration() {
  if (!isPostgres()) return;
  await run(`
    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      phone TEXT,
      source TEXT DEFAULT 'site',
      confirmed INTEGER DEFAULT 0,
      ip_hash TEXT,
      subscribed_at TEXT DEFAULT CURRENT_TIMESTAMP,
      confirmed_at TEXT
    )
  `);
  for (const [column, definition] of [
    ['unsubscribed_at', 'TEXT'],
    ['updated_at', 'TEXT'],
    ['welcome_sent_at', 'TEXT'],
  ]) {
    await run(
      `ALTER TABLE newsletter_subscribers ADD COLUMN IF NOT EXISTS ${column} ${definition}`
    );
  }
  await run(`
    CREATE TABLE IF NOT EXISTS email_campaigns (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'herald',
      title TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_text TEXT NOT NULL,
      release_url TEXT,
      status TEXT NOT NULL DEFAULT 'sending',
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT
    )
  `);
  await run(`
    CREATE TABLE IF NOT EXISTS email_deliveries (
      id BIGSERIAL PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(campaign_id, email)
    )
  `);
  await run(
    'CREATE INDEX IF NOT EXISTS idx_email_deliveries_campaign_status ON email_deliveries(campaign_id, status)'
  );
  await run(
    'CREATE INDEX IF NOT EXISTS idx_newsletter_active ON newsletter_subscribers(confirmed, unsubscribed_at)'
  );
}

module.exports = { migrate, runMigration };
