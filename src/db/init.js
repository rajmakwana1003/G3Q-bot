const pool = require('./pool');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_users (
  id SERIAL PRIMARY KEY,
  telegram_id BIGINT UNIQUE NOT NULL,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS g3q_accounts (
  id SERIAL PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL REFERENCES bot_users(id) ON DELETE CASCADE,
  g3q_user_id TEXT,
  name TEXT,
  mobile TEXT NOT NULL,
  role TEXT DEFAULT 'citizen',
  district TEXT,
  taluka TEXT,
  institute TEXT,
  grade TEXT,
  token TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  already_played BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(telegram_user_id, mobile)
);

CREATE TABLE IF NOT EXISTS quiz_sessions (
  id SERIAL PRIMARY KEY,
  session_id TEXT NOT NULL,
  telegram_user_id INTEGER REFERENCES bot_users(id) ON DELETE SET NULL,
  g3q_account_id INTEGER REFERENCES g3q_accounts(id) ON DELETE CASCADE,
  week INTEGER DEFAULT 4,
  quiz_title TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  question_count INTEGER DEFAULT 15,
  correct_count INTEGER DEFAULT 0,
  wrong_count INTEGER DEFAULT 0,
  percentage NUMERIC(5,2) DEFAULT 0,
  target_time_ms INTEGER NOT NULL,
  actual_time_ms INTEGER DEFAULT 0,
  configured_min_ms INTEGER,
  configured_max_ms INTEGER,
  certificate_id TEXT,
  answers JSONB,
  timings JSONB,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS bot_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_g3q_accounts_tg_user ON g3q_accounts(telegram_user_id);
CREATE INDEX IF NOT EXISTS idx_quiz_sessions_account ON quiz_sessions(g3q_account_id);
CREATE INDEX IF NOT EXISTS idx_quiz_sessions_tg_user ON quiz_sessions(telegram_user_id);
CREATE INDEX IF NOT EXISTS idx_quiz_sessions_started_at ON quiz_sessions(started_at DESC);
`;

async function initDatabase() {
  const client = await pool.connect();
  try {
    await client.query(SCHEMA_SQL);

    // Seed default randomized submit time range: 50 sec (50000ms) to 1 min (60000ms)
    await client.query(
      `INSERT INTO bot_settings (key, value)
       VALUES ('submit_time_range', $1::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify({ minMs: 50000, maxMs: 60000 })]
    );

    await client.query(
      `INSERT INTO bot_settings (key, value)
       VALUES ('bot_config', $1::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify({ allowNewUsers: true, defaultLanguage: 'en' })]
    );

    console.log('[DB] Neon PostgreSQL schema initialized successfully.');
  } finally {
    client.release();
  }
}

if (require.main === module) {
  initDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[DB Init Failed]', err);
      process.exit(1);
    });
}

module.exports = { initDatabase };
