const pool = require('./pool');

function getAdminIdSet() {
  const raw = process.env.ADMIN_TELEGRAM_IDS || '';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

// ==================== BOT USERS ====================

async function upsertBotUser(tgUser) {
  const adminIds = getAdminIdSet();
  const isEnvAdmin = adminIds.has(String(tgUser.id));

  const { rows } = await pool.query(
    `INSERT INTO bot_users (telegram_id, username, first_name, last_name, role, last_active_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (telegram_id) DO UPDATE SET
       username = COALESCE(EXCLUDED.username, bot_users.username),
       first_name = COALESCE(EXCLUDED.first_name, bot_users.first_name),
       last_name = COALESCE(EXCLUDED.last_name, bot_users.last_name),
       role = CASE WHEN $6 THEN 'admin' ELSE bot_users.role END,
       last_active_at = NOW()
     RETURNING *`,
    [
      tgUser.id,
      tgUser.username || null,
      tgUser.first_name || null,
      tgUser.last_name || null,
      isEnvAdmin ? 'admin' : 'user',
      isEnvAdmin,
    ]
  );
  return rows[0];
}

async function getBotUserByTelegramId(telegramId) {
  const { rows } = await pool.query(
    'SELECT * FROM bot_users WHERE telegram_id = $1',
    [telegramId]
  );
  return rows[0] || null;
}

async function getBotUserById(id) {
  const { rows } = await pool.query('SELECT * FROM bot_users WHERE id = $1', [id]);
  return rows[0] || null;
}

async function listAdminTelegramIds() {
  const { rows } = await pool.query(
    "SELECT telegram_id FROM bot_users WHERE role = 'admin' AND status = 'active'"
  );
  const ids = new Set(rows.map((r) => String(r.telegram_id)));
  for (const envId of getAdminIdSet()) {
    ids.add(String(envId));
  }
  return Array.from(ids);
}

async function listAllBotUsersWithStats() {
  const { rows } = await pool.query(`
    SELECT
      u.*,
      COUNT(DISTINCT a.id)::int AS accounts_count,
      COUNT(DISTINCT s.id)::int AS sessions_count,
      COUNT(DISTINCT CASE WHEN s.status = 'submitted' THEN s.id END)::int AS submitted_count,
      MAX(s.started_at) AS last_session_at
    FROM bot_users u
    LEFT JOIN g3q_accounts a ON a.telegram_user_id = u.id
    LEFT JOIN quiz_sessions s ON s.telegram_user_id = u.id
    GROUP BY u.id
    ORDER BY u.last_active_at DESC
  `);
  return rows;
}

async function updateBotUserRole(userId, role) {
  const validRole = role === 'admin' ? 'admin' : 'user';
  const { rows } = await pool.query(
    'UPDATE bot_users SET role = $1 WHERE id = $2 RETURNING *',
    [validRole, userId]
  );
  return rows[0] || null;
}

async function updateBotUserStatus(userId, status) {
  const validStatus = status === 'blocked' ? 'blocked' : 'active';
  const { rows } = await pool.query(
    'UPDATE bot_users SET status = $1 WHERE id = $2 RETURNING *',
    [validStatus, userId]
  );
  return rows[0] || null;
}

// ==================== G3Q ACCOUNTS ====================

async function upsertG3QAccount({
  telegramUserId,
  g3qUserId = null,
  name = 'Candidate',
  mobile,
  role = 'citizen',
  district = null,
  taluka = null,
  institute = null,
  grade = null,
  token,
  alreadyPlayed = false,
}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE g3q_accounts SET is_active = FALSE WHERE telegram_user_id = $1',
      [telegramUserId]
    );
    const { rows } = await client.query(
      `INSERT INTO g3q_accounts (
        telegram_user_id, g3q_user_id, name, mobile, role, district, taluka, institute, grade, token, is_active, already_played, last_login_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE, $11, NOW())
      ON CONFLICT (telegram_user_id, mobile) DO UPDATE SET
        g3q_user_id = COALESCE(EXCLUDED.g3q_user_id, g3q_accounts.g3q_user_id),
        name = COALESCE(EXCLUDED.name, g3q_accounts.name),
        role = COALESCE(EXCLUDED.role, g3q_accounts.role),
        district = COALESCE(EXCLUDED.district, g3q_accounts.district),
        taluka = COALESCE(EXCLUDED.taluka, g3q_accounts.taluka),
        institute = COALESCE(EXCLUDED.institute, g3q_accounts.institute),
        grade = COALESCE(EXCLUDED.grade, g3q_accounts.grade),
        token = EXCLUDED.token,
        is_active = TRUE,
        already_played = EXCLUDED.already_played,
        last_login_at = NOW()
      RETURNING *`,
      [
        telegramUserId,
        g3qUserId ? String(g3qUserId) : null,
        name,
        mobile,
        role,
        district,
        taluka,
        institute,
        grade,
        token,
        alreadyPlayed,
      ]
    );
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getActiveAccountForUser(telegramUserId) {
  const { rows } = await pool.query(
    `SELECT * FROM g3q_accounts
     WHERE telegram_user_id = $1
     ORDER BY is_active DESC, last_login_at DESC
     LIMIT 1`,
    [telegramUserId]
  );
  return rows[0] || null;
}

async function listAccountsForUser(telegramUserId) {
  const { rows } = await pool.query(
    `SELECT
      a.*,
      COUNT(s.id)::int AS sessions_count,
      COUNT(CASE WHEN s.status = 'submitted' THEN 1 END)::int AS submitted_count,
      MAX(s.completed_at) AS last_quiz_at
     FROM g3q_accounts a
     LEFT JOIN quiz_sessions s ON s.g3q_account_id = a.id
     WHERE a.telegram_user_id = $1
     GROUP BY a.id
     ORDER BY a.is_active DESC, a.last_login_at DESC`,
    [telegramUserId]
  );
  return rows;
}

async function listAllAccountsWithUsers() {
  const { rows } = await pool.query(`
    SELECT
      a.*,
      u.telegram_id,
      u.username AS tg_username,
      u.first_name AS tg_first_name,
      u.last_name AS tg_last_name,
      COUNT(s.id)::int AS sessions_count,
      COUNT(CASE WHEN s.status = 'submitted' THEN 1 END)::int AS submitted_count,
      MAX(s.completed_at) AS last_quiz_at
    FROM g3q_accounts a
    JOIN bot_users u ON u.id = a.telegram_user_id
    LEFT JOIN quiz_sessions s ON s.g3q_account_id = a.id
    GROUP BY a.id, u.id
    ORDER BY a.last_login_at DESC
  `);
  return rows;
}

async function switchActiveAccount(telegramUserId, accountId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE g3q_accounts SET is_active = FALSE WHERE telegram_user_id = $1',
      [telegramUserId]
    );
    const { rows } = await client.query(
      'UPDATE g3q_accounts SET is_active = TRUE WHERE id = $1 AND telegram_user_id = $2 RETURNING *',
      [accountId, telegramUserId]
    );
    await client.query('COMMIT');
    return rows[0] || null;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function markAccountPlayed(accountId, alreadyPlayed = true) {
  await pool.query('UPDATE g3q_accounts SET already_played = $1 WHERE id = $2', [
    alreadyPlayed,
    accountId,
  ]);
}

async function getG3QAccountById(accountId) {
  const { rows } = await pool.query('SELECT * FROM g3q_accounts WHERE id = $1', [accountId]);
  return rows[0] || null;
}

async function deleteG3QAccount(accountId) {
  await pool.query('DELETE FROM g3q_accounts WHERE id = $1', [accountId]);
}

// ==================== QUIZ SESSIONS ("SEASONS") ====================

async function createQuizSession({
  sessionId,
  telegramUserId,
  g3qAccountId,
  week = 4,
  quizTitle = 'G3Q Quiz',
  questionCount = 15,
  targetTimeMs,
  configuredMinMs,
  configuredMaxMs,
}) {
  const { rows } = await pool.query(
    `INSERT INTO quiz_sessions (
      session_id, telegram_user_id, g3q_account_id, week, quiz_title, status,
      question_count, target_time_ms, configured_min_ms, configured_max_ms, started_at
    ) VALUES ($1, $2, $3, $4, $5, 'running', $6, $7, $8, $9, NOW())
    RETURNING *`,
    [
      String(sessionId),
      telegramUserId,
      g3qAccountId,
      week,
      quizTitle,
      questionCount,
      Math.round(targetTimeMs),
      Math.round(configuredMinMs),
      Math.round(configuredMaxMs),
    ]
  );
  return rows[0];
}

async function completeQuizSession(
  id,
  {
    correctCount = 15,
    wrongCount = 0,
    percentage = 100,
    actualTimeMs,
    certificateId = null,
    answers = null,
    timings = null,
  }
) {
  const { rows } = await pool.query(
    `UPDATE quiz_sessions SET
      status = 'submitted',
      correct_count = $1,
      wrong_count = $2,
      percentage = $3,
      actual_time_ms = $4,
      certificate_id = $5,
      answers = $6::jsonb,
      timings = $7::jsonb,
      completed_at = NOW()
     WHERE id = $8
     RETURNING *`,
    [
      correctCount,
      wrongCount,
      percentage,
      Math.round(actualTimeMs),
      certificateId,
      answers ? JSON.stringify(answers) : null,
      timings ? JSON.stringify(timings) : null,
      id,
    ]
  );
  return rows[0] || null;
}

async function failQuizSession(id, errorMessage) {
  const { rows } = await pool.query(
    `UPDATE quiz_sessions SET
      status = 'failed',
      error_message = $1,
      completed_at = NOW()
     WHERE id = $2
     RETURNING *`,
    [String(errorMessage || 'Unknown error'), id]
  );
  return rows[0] || null;
}

async function syncG3QSessionsForAccount({ telegramUserId, g3qAccountId, sessions = [] }) {
  if (!Array.isArray(sessions) || !sessions.length) return 0;
  let synced = 0;
  for (const s of sessions) {
    const sid = String(s.id || s.sessionId || '');
    if (!sid) continue;

    const existing = await pool.query(
      'SELECT id FROM quiz_sessions WHERE g3q_account_id = $1 AND session_id = $2 LIMIT 1',
      [g3qAccountId, sid]
    );
    if (existing.rows.length > 0) continue;

    const status =
      s.status === 'submitted' || s.status === 'completed' || s.completedAt
        ? 'submitted'
        : s.status === 'failed'
          ? 'failed'
          : 'running';

    const totalTimeMs = Number(s.totalTimeMs || s.elapsedMs || 0);
    const qCount = Number(s.questionCount || 15);
    const correctCount = Number(s.correctCount ?? 0);
    const wrongCount = Number(s.wrongCount ?? Math.max(0, qCount - correctCount));
    const percentage = Number(s.percentage ?? (qCount > 0 ? Math.round((correctCount / qCount) * 100) : 0));

    await pool.query(
      `INSERT INTO quiz_sessions (
        session_id, telegram_user_id, g3q_account_id, week, quiz_title, status,
        question_count, correct_count, wrong_count, percentage,
        target_time_ms, actual_time_ms, certificate_id, started_at, completed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        sid,
        telegramUserId,
        g3qAccountId,
        Number(s.week || 4),
        s.quizTitle || 'G3Q Quiz',
        status,
        qCount,
        correctCount,
        wrongCount,
        percentage,
        totalTimeMs,
        totalTimeMs,
        s.certificateId || null,
        s.startedAt ? new Date(s.startedAt) : new Date(),
        s.completedAt ? new Date(s.completedAt) : status === 'submitted' ? new Date() : null,
      ]
    );
    synced++;
  }
  return synced;
}

async function listSessionsForAccount(g3qAccountId) {
  const { rows } = await pool.query(
    `SELECT * FROM quiz_sessions
     WHERE g3q_account_id = $1
     ORDER BY started_at DESC`,
    [g3qAccountId]
  );
  return rows;
}

async function listSessionsForUser(telegramUserId) {
  const { rows } = await pool.query(
    `SELECT
      s.*,
      a.name AS account_name,
      a.mobile AS account_mobile,
      a.district AS account_district
     FROM quiz_sessions s
     LEFT JOIN g3q_accounts a ON a.id = s.g3q_account_id
     WHERE s.telegram_user_id = $1
     ORDER BY s.started_at DESC`,
    [telegramUserId]
  );
  return rows;
}

async function listAllSessionsWithDetails({ limit = 100, status = null, userId = null, accountId = null } = {}) {
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`s.status = $${params.length}`);
  }
  if (userId) {
    params.push(userId);
    conditions.push(`s.telegram_user_id = $${params.length}`);
  }
  if (accountId) {
    params.push(accountId);
    conditions.push(`s.g3q_account_id = $${params.length}`);
  }

  params.push(limit);
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows } = await pool.query(
    `SELECT
      s.*,
      u.telegram_id,
      u.username AS tg_username,
      u.first_name AS tg_first_name,
      u.last_name AS tg_last_name,
      a.name AS account_name,
      a.mobile AS account_mobile,
      a.district AS account_district,
      a.taluka AS account_taluka,
      a.role AS account_role
     FROM quiz_sessions s
     LEFT JOIN bot_users u ON u.id = s.telegram_user_id
     LEFT JOIN g3q_accounts a ON a.id = s.g3q_account_id
     ${whereClause}
     ORDER BY s.started_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows;
}

// ==================== SETTINGS ====================

async function getSubmitTimeRange() {
  const { rows } = await pool.query(
    "SELECT value FROM bot_settings WHERE key = 'submit_time_range'"
  );
  const val = rows[0]?.value || { minMs: 50000, maxMs: 60000 };
  return {
    minMs: Number(val.minMs) || 50000,
    maxMs: Number(val.maxMs) || 60000,
  };
}

async function setSubmitTimeRange(minMs, maxMs) {
  const cleanMin = Math.max(1000, Math.round(Number(minMs)));
  const cleanMax = Math.max(cleanMin, Math.round(Number(maxMs)));
  const payload = { minMs: cleanMin, maxMs: cleanMax };
  await pool.query(
    `INSERT INTO bot_settings (key, value, updated_at)
     VALUES ('submit_time_range', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [JSON.stringify(payload)]
  );
  return payload;
}

async function getBotConfig() {
  const { rows } = await pool.query(
    "SELECT value FROM bot_settings WHERE key = 'bot_config'"
  );
  return rows[0]?.value || { allowNewUsers: true, defaultLanguage: 'en' };
}

async function setBotConfig(patch) {
  const current = await getBotConfig();
  const next = { ...current, ...patch };
  await pool.query(
    `INSERT INTO bot_settings (key, value, updated_at)
     VALUES ('bot_config', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [JSON.stringify(next)]
  );
  return next;
}

// ==================== STATS ====================

async function getDashboardStats() {
  const [usersRes, accountsRes, sessionsRes, range] = await Promise.all([
    pool.query(`
      SELECT
        COUNT(*)::int AS total_users,
        COUNT(CASE WHEN status = 'active' THEN 1 END)::int AS active_users,
        COUNT(CASE WHEN role = 'admin' THEN 1 END)::int AS admin_users
      FROM bot_users
    `),
    pool.query(`
      SELECT
        COUNT(*)::int AS total_accounts,
        COUNT(CASE WHEN already_played THEN 1 END)::int AS played_accounts
      FROM g3q_accounts
    `),
    pool.query(`
      SELECT
        COUNT(*)::int AS total_sessions,
        COUNT(CASE WHEN status = 'submitted' THEN 1 END)::int AS submitted_sessions,
        COUNT(CASE WHEN status = 'running' THEN 1 END)::int AS running_sessions,
        COUNT(CASE WHEN status = 'failed' THEN 1 END)::int AS failed_sessions,
        COALESCE(ROUND(AVG(CASE WHEN status = 'submitted' AND actual_time_ms > 0 THEN actual_time_ms END)), 0)::int AS avg_time_ms
      FROM quiz_sessions
    `),
    getSubmitTimeRange(),
  ]);

  return {
    users: usersRes.rows[0],
    accounts: accountsRes.rows[0],
    sessions: sessionsRes.rows[0],
    submitTimeRange: range,
  };
}

module.exports = {
  upsertBotUser,
  getBotUserByTelegramId,
  getBotUserById,
  listAdminTelegramIds,
  listAllBotUsersWithStats,
  updateBotUserRole,
  updateBotUserStatus,
  upsertG3QAccount,
  getActiveAccountForUser,
  listAccountsForUser,
  listAllAccountsWithUsers,
  switchActiveAccount,
  markAccountPlayed,
  getG3QAccountById,
  deleteG3QAccount,
  createQuizSession,
  completeQuizSession,
  failQuizSession,
  syncG3QSessionsForAccount,
  listSessionsForAccount,
  listSessionsForUser,
  listAllSessionsWithDetails,
  getSubmitTimeRange,
  setSubmitTimeRange,
  getBotConfig,
  setBotConfig,
  getDashboardStats,
};
