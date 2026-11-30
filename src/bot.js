const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Telegraf, Markup } = require('telegraf');
const db = require('./db/queries');
const g3q = require('./services/g3qClient');
const { executeAutomatedQuiz } = require('./services/quizExecutor');
const {
  launchChromeWithAccount,
  resolveG3QUserObject,
  buildConsoleSnippet,
} = require('./services/chromeLauncher');

// In-memory conversation state & active quiz locks
const userStates = new Map(); // telegramId -> { step, ... }
const activeQuizLocks = new Set(); // accountId

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildMainMenu(isAdmin = false) {
  const rows = [
    ['📱 Login via OTP', '🚀 Start Quiz'],
    ['👤 My Accounts', '📊 My Sessions'],
  ];
  if (isAdmin) {
    rows.push(['🛡️ Admin Panel']);
  }
  return Markup.keyboard(rows).resize();
}

function formatMs(ms) {
  if (!ms) return '0.00s';
  return `${(Number(ms) / 1000).toFixed(2)}s`;
}

function progressBar(current, total, width = 12) {
  const filled = Math.round((current / total) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function isUnregisteredError(msg = '', status = 0) {
  const lower = String(msg).toLowerCase();
  return (
    status === 404 ||
    lower.includes('not found') ||
    lower.includes('not registered') ||
    lower.includes('no account') ||
    lower.includes('does not exist') ||
    lower.includes('signup') ||
    lower.includes('register first')
  );
}

function isQuizClosedWindow(msg = '') {
  const lower = String(msg).toLowerCase();
  if (
    lower.includes('closed') ||
    lower.includes('not open') ||
    lower.includes('quiz hours') ||
    lower.includes('time window') ||
    lower.includes('between') ||
    lower.includes('8 am') ||
    lower.includes('8:00') ||
    lower.includes('10 pm') ||
    lower.includes('10:00') ||
    lower.includes('22:00') ||
    lower.includes('schedule') ||
    lower.includes('ended')
  ) {
    return true;
  }
  return false;
}

function isOutsideQuizHoursIST() {
  const nowIst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const hour = nowIst.getHours();
  // Quiz is open 8:00 AM (8) to 10:00 PM (22)
  return hour < 8 || hour >= 22;
}

async function notifyAdmins(telegram, htmlText) {
  try {
    const adminIds = await db.listAdminTelegramIds();
    await Promise.all(
      adminIds.map((id) =>
        telegram.sendMessage(id, htmlText, { parse_mode: 'HTML' }).catch(() => {})
      )
    );
  } catch (err) {
    console.error('[Admin Notify Error]', err.message);
  }
}

function createBot(token) {
  const bot = new Telegraf(token);

  // Middleware: register/sync user in Neon PostgreSQL & check block status
  bot.use(async (ctx, next) => {
    if (!ctx.from) return;
    try {
      const botUser = await db.upsertBotUser(ctx.from);
      if (botUser.status === 'blocked') {
        if (ctx.callbackQuery) {
          await ctx.answerCbQuery('Your access has been restricted by an admin.', { show_alert: true });
        } else {
          await ctx.reply('🚫 Your access to this bot has been restricted by an administrator.');
        }
        return;
      }
      ctx.botUser = botUser;
      return next();
    } catch (err) {
      console.error('[Bot Middleware Error]', err.message);
      return next();
    }
  });

  // /start
  bot.start(async (ctx) => {
    userStates.delete(ctx.from.id);
    const isAdmin = ctx.botUser?.role === 'admin';
    const activeAcc = await db.getActiveAccountForUser(ctx.botUser.id);

    const lines = [
      `👋 <b>Welcome to G3Q Quiz Bot</b>, ${escHtml(ctx.from.first_name || 'User')}!`,
      '',
      activeAcc
        ? `✅ <b>Active Account:</b> ${escHtml(activeAcc.name || 'Candidate')} (<code>${escHtml(activeAcc.mobile)}</code>)`
        : `ℹ️ <i>No G3Q account linked yet. Tap 📱 Login via OTP to get started.</i>`,
      '',
      'Choose an option below:',
    ];
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...buildMainMenu(isAdmin),
    });
  });

  // /cancel
  bot.command('cancel', async (ctx) => {
    userStates.delete(ctx.from.id);
    await ctx.reply('❌ Current action cancelled.', buildMainMenu(ctx.botUser?.role === 'admin'));
  });

  // ==================== OTP LOGIN FLOW ====================

  async function startOtpFlow(ctx) {
    userStates.set(ctx.from.id, { step: 'awaiting_mobile' });
    await ctx.reply(
      '📱 <b>G3Q OTP Login</b>\n\nPlease enter your <b>10-digit mobile number</b> (e.g. <code>9876543210</code>):\n<i>(Send /cancel to abort)</i>',
      { parse_mode: 'HTML' }
    );
  }

  bot.command('login', startOtpFlow);
  bot.hears('📱 Login via OTP', startOtpFlow);
  bot.action('login_otp', async (ctx) => {
    await ctx.answerCbQuery();
    await startOtpFlow(ctx);
  });

  // ==================== START QUIZ FLOW ====================

  async function handleStartQuiz(ctx) {
    const account = await db.getActiveAccountForUser(ctx.botUser.id);
    if (!account) {
      return ctx.reply(
        '⚠️ No active G3Q account found.\nPlease tap <b>📱 Login via OTP</b> first to link your account.',
        { parse_mode: 'HTML', ...buildMainMenu(ctx.botUser?.role === 'admin') }
      );
    }

    if (activeQuizLocks.has(account.id)) {
      return ctx.reply('⏳ A quiz is already running for this account. Please wait for it to finish.');
    }

    activeQuizLocks.add(account.id);
    const statusMsg = await ctx.reply(
      `🚀 <b>Starting Quiz</b>\n👤 Account: <b>${escHtml(account.name || 'Candidate')}</b> (<code>${escHtml(account.mobile)}</code>)\n\n⏳ Connecting to G3Q...`,
      { parse_mode: 'HTML' }
    );

    let lastEditAt = 0;
    try {
      const result = await executeAutomatedQuiz({
        botUser: ctx.botUser,
        account,
        onProgress: async ({ index, total }) => {
          const now = Date.now();
          if (index === total || index % 3 === 0 || now - lastEditAt > 4000) {
            lastEditAt = now;
            const bar = progressBar(index, total);
            await ctx.telegram
              .editMessageText(
                ctx.chat.id,
                statusMsg.message_id,
                undefined,
                `🚀 <b>Quiz in Progress</b>\n👤 Account: <b>${escHtml(account.name || 'Candidate')}</b> (<code>${escHtml(account.mobile)}</code>)\n\n` +
                  `<code>[${bar}]</code> <b>${index}/${total}</b>`,
                { parse_mode: 'HTML' }
              )
              .catch(() => {});
          }
        },
      });

      const doneText = [
        '✅ <b>Quiz Submitted Successfully!</b>',
        '',
        `👤 <b>Account:</b> ${escHtml(account.name || 'Candidate')} (<code>${escHtml(account.mobile)}</code>)`,
        `🎯 <b>Score:</b> <code>${result.correctCount}/${result.questionCount}</code> (${result.percentage}%)`,
        `⏱️ <b>Submit Time:</b> <code>${formatMs(result.actualTimeMs)}</code>`,
        result.certificateId ? `🏅 <b>Certificate ID:</b> <code>${escHtml(result.certificateId)}</code>` : null,
        `🆔 <b>Session ID:</b> <code>${escHtml(result.session.session_id)}</code>`,
      ]
        .filter(Boolean)
        .join('\n');

      await ctx.telegram
        .editMessageText(ctx.chat.id, statusMsg.message_id, undefined, doneText, {
          parse_mode: 'HTML',
        })
        .catch(() => ctx.reply(doneText, { parse_mode: 'HTML' }));

      // Notify all admins directly
      const tgHandle = ctx.from.username ? ` (@${escHtml(ctx.from.username)})` : '';
      const adminNotif = [
        '🔔 <b>New Quiz Completed!</b>',
        '',
        `👥 <b>Telegram User:</b> ${escHtml(ctx.from.first_name || 'User')}${tgHandle} (<code>${ctx.from.id}</code>)`,
        `📱 <b>G3Q Account:</b> ${escHtml(account.name || 'Candidate')} (<code>${escHtml(account.mobile)}</code>)`,
        `🎯 <b>Score:</b> <code>${result.correctCount}/${result.questionCount}</code> (${result.percentage}%)`,
        `⏱️ <b>Submit Time:</b> <code>${formatMs(result.actualTimeMs)}</code> (Target: <code>${formatMs(result.targetTimeMs)}</code> | Window: <code>${(result.range.minMs / 1000).toFixed(1)}s–${(result.range.maxMs / 1000).toFixed(1)}s</code>)`,
        result.certificateId ? `🏅 <b>Certificate ID:</b> <code>${escHtml(result.certificateId)}</code>` : null,
        `🆔 <b>Session ID:</b> <code>${escHtml(result.session.session_id)}</code>`,
      ]
        .filter(Boolean)
        .join('\n');
      notifyAdmins(ctx.telegram, adminNotif);
    } catch (err) {
      console.error('[Quiz Play Error]', account.mobile, err.message);
      let errText;
      if (err.alreadyPlayed) {
        errText = `ℹ️ <b>Already Played</b>\n\nThis account has already completed this week's quiz.`;
      } else if (isQuizClosedWindow(err.message) || isOutsideQuizHoursIST()) {
        errText =
          `⏰ <b>Quiz Closed</b>\n\n` +
          `The G3Q quiz is currently closed.\n` +
          `Quiz hours are <b>8:00 AM – 10:00 PM</b>. Please try again when the quiz is open.`;
      } else {
        errText = `⚠️ <b>Something went wrong</b>\n\nError playing quiz. Please try again later.`;
      }
      await ctx.telegram
        .editMessageText(ctx.chat.id, statusMsg.message_id, undefined, errText, {
          parse_mode: 'HTML',
        })
        .catch(() => ctx.reply(errText, { parse_mode: 'HTML' }));

      // Notify admins about the quiz attempt/error
      const tgHandle = ctx.from.username ? ` (@${escHtml(ctx.from.username)})` : '';
      const adminErrNotif = [
        '⚠️ <b>Quiz Play Alert</b>',
        '',
        `👥 <b>Telegram User:</b> ${escHtml(ctx.from.first_name || 'User')}${tgHandle} (<code>${ctx.from.id}</code>)`,
        `📱 <b>G3Q Account:</b> ${escHtml(account.name || 'Candidate')} (<code>${escHtml(account.mobile)}</code>)`,
        `❌ <b>Reason:</b> ${escHtml(err.message)}`,
      ].join('\n');
      notifyAdmins(ctx.telegram, adminErrNotif);
    } finally {
      activeQuizLocks.delete(account.id);
    }
  }

  bot.command('play', handleStartQuiz);
  bot.hears('🚀 Start Quiz', handleStartQuiz);
  bot.action('start_quiz_now', async (ctx) => {
    await ctx.answerCbQuery();
    await handleStartQuiz(ctx);
  });

  // ==================== MY ACCOUNTS ====================

  async function handleMyAccounts(ctx) {
    const accounts = await db.listAccountsForUser(ctx.botUser.id);
    if (!accounts.length) {
      return ctx.reply(
        '📭 You have not logged into any G3Q accounts yet.\nTap <b>📱 Login via OTP</b> to add one.',
        { parse_mode: 'HTML' }
      );
    }

    const lines = ['👤 <b>Your Linked G3Q Accounts:</b>\n'];
    const buttons = [];
    accounts.forEach((acc, i) => {
      const activeTag = acc.is_active ? '✅ [ACTIVE]' : '';
      const playedTag = acc.already_played ? '🏁 Played' : '🟢 Ready';
      lines.push(
        `${i + 1}. <b>${escHtml(acc.name || 'Candidate')}</b> ${activeTag}\n   📱 <code>${escHtml(acc.mobile)}</code> | ${playedTag} | 📊 ${acc.sessions_count} sessions`
      );
      if (!acc.is_active) {
        buttons.push([
          Markup.button.callback(`Switch to ${acc.name || acc.mobile}`, `switch_acc:${acc.id}`),
        ]);
      }
    });
    buttons.push([Markup.button.callback('➕ Login Another Account', 'login_otp')]);

    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(buttons),
    });
  }

  bot.command('accounts', handleMyAccounts);
  bot.hears('👤 My Accounts', handleMyAccounts);

  bot.action(/^switch_acc:(\d+)$/, async (ctx) => {
    const accountId = Number(ctx.match[1]);
    const switched = await db.switchActiveAccount(ctx.botUser.id, accountId);
    if (!switched) {
      return ctx.answerCbQuery('Account not found.', { show_alert: true });
    }
    await ctx.answerCbQuery(`Switched to ${switched.name || switched.mobile}`);
    await ctx.reply(
      `✅ Active account switched to <b>${escHtml(switched.name || 'Candidate')}</b> (<code>${escHtml(switched.mobile)}</code>).`,
      { parse_mode: 'HTML' }
    );
  });

  // ==================== MY SESSIONS ====================

  async function handleMySessions(ctx) {
    const sessions = await db.listSessionsForUser(ctx.botUser.id);
    if (!sessions.length) {
      return ctx.reply('📊 No quiz sessions recorded yet. Tap <b>🚀 Start Quiz</b> to play!', {
        parse_mode: 'HTML',
      });
    }

    const lines = ['📊 <b>Your Recent Quiz Sessions:</b>\n'];
    sessions.slice(0, 10).forEach((s, i) => {
      const icon = s.status === 'submitted' ? '✅' : s.status === 'running' ? '⏳' : '❌';
      const timeStr = s.actual_time_ms ? formatMs(s.actual_time_ms) : formatMs(s.target_time_ms);
      lines.push(
        `${i + 1}. ${icon} <b>${escHtml(s.account_name || s.account_mobile || 'Account')}</b>\n` +
          `   🎯 ${s.correct_count}/${s.question_count} | ⏱️ <code>${timeStr}</code> | <code>${escHtml(s.status.toUpperCase())}</code>`
      );
    });

    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
  }

  bot.command('sessions', handleMySessions);
  bot.hears('📊 My Sessions', handleMySessions);

  // ==================== ADMIN PANEL ====================

  async function showAdminPanel(ctx) {
    if (ctx.botUser?.role !== 'admin') {
      return ctx.reply('🚫 Admin access required.');
    }
    const stats = await db.getDashboardStats();
    const minS = (stats.submitTimeRange.minMs / 1000).toFixed(1);
    const maxS = (stats.submitTimeRange.maxMs / 1000).toFixed(1);
    const adminUrl = `http://localhost:${process.env.ADMIN_PORT || 4000}`;

    const text = [
      '🛡️ <b>Admin Control Panel</b>',
      '',
      `👥 <b>Users:</b> <code>${stats.users.total_users}</code> (${stats.users.active_users} active)`,
      `📱 <b>G3Q Accounts:</b> <code>${stats.accounts.total_accounts}</code>`,
      `📊 <b>Quiz Sessions:</b> <code>${stats.sessions.total_sessions}</code> (${stats.sessions.submitted_sessions} submitted)`,
      `⏱️ <b>Random Submit Range:</b> <code>${minS}s – ${maxS}s</code>`,
      `🌐 <b>Web Admin UI:</b> ${escHtml(adminUrl)}`,
    ].join('\n');

    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('⏱️ Set Random Time Range', 'admin_timer')],
      [
        Markup.button.callback('👥 Users', 'admin_users'),
        Markup.button.callback('📱 Accounts', 'admin_accounts'),
      ],
      [Markup.button.callback('📊 Recent Sessions', 'admin_sessions')],
    ]);

    await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  }

  bot.command('admin', showAdminPanel);
  bot.hears('🛡️ Admin Panel', showAdminPanel);

  bot.action('admin_timer', async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    await ctx.answerCbQuery();
    const range = await db.getSubmitTimeRange();
    await ctx.reply(
      `⏱️ <b>Configure Random Submit Time Range</b>\nCurrent: <code>${(range.minMs / 1000).toFixed(1)}s – ${(range.maxMs / 1000).toFixed(1)}s</code>\n\nChoose a preset or set a custom range:`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('50s – 60s (Default)', 'set_timer:50000:60000'),
            Markup.button.callback('50.1s – 55s', 'set_timer:50100:55000'),
          ],
          [
            Markup.button.callback('52s – 58s', 'set_timer:52000:58000'),
            Markup.button.callback('55s – 65s', 'set_timer:55000:65000'),
          ],
          [Markup.button.callback('✏️ Custom Min/Max (sec)', 'set_timer_custom')],
        ]),
      }
    );
  });

  bot.action(/^set_timer:(\d+):(\d+)$/, async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    const minMs = Number(ctx.match[1]);
    const maxMs = Number(ctx.match[2]);
    const updated = await db.setSubmitTimeRange(minMs, maxMs);
    await ctx.answerCbQuery('Time range updated!');
    await ctx.reply(
      `✅ Random submit time range updated to <b>${(updated.minMs / 1000).toFixed(1)}s – ${(updated.maxMs / 1000).toFixed(1)}s</b>.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.action('set_timer_custom', async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    await ctx.answerCbQuery();
    userStates.set(ctx.from.id, { step: 'awaiting_admin_timer' });
    await ctx.reply(
      '✏️ Send the <b>min</b> and <b>max</b> seconds separated by a space (e.g. <code>50 60</code> or <code>51.5 58.5</code>):',
      { parse_mode: 'HTML' }
    );
  });

  async function renderAdminUsersMessage(ctx, edit = false) {
    const users = await db.listAllBotUsersWithStats();
    if (!users.length) {
      return ctx.reply('No users yet.');
    }

    const lines = ['👥 <b>Registered Bot Users:</b>\n'];
    const buttons = [];
    users.slice(0, 12).forEach((u, i) => {
      const badge = u.role === 'admin' ? '🛡️' : '👤';
      const st = u.status === 'blocked' ? '🚫 Blocked' : '🟢 Active';
      const handle = u.username ? ` (@${escHtml(u.username)})` : '';
      lines.push(
        `${i + 1}. ${badge} <b>${escHtml(u.first_name || 'User')}</b>${handle} — ${st}\n` +
          `   ID: <code>${u.telegram_id}</code> | Accounts: ${u.accounts_count} | Sessions: ${u.sessions_count}`
      );
      const labelName = (u.first_name || String(u.telegram_id)).slice(0, 14);
      const toggleStatusText = u.status === 'blocked' ? `✅ Unblock ${labelName}` : `🚫 Block ${labelName}`;
      const nextStatus = u.status === 'blocked' ? 'active' : 'blocked';
      const toggleRoleText = u.role === 'admin' ? `⬇️ User: ${labelName}` : `🛡️ Admin: ${labelName}`;
      const nextRole = u.role === 'admin' ? 'user' : 'admin';
      buttons.push([
        Markup.button.callback(toggleStatusText, `adm_ustatus:${u.id}:${nextStatus}`),
        Markup.button.callback(toggleRoleText, `adm_urole:${u.id}:${nextRole}`),
      ]);
    });

    const opts = { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) };
    if (edit) {
      await ctx.editMessageText(lines.join('\n'), opts).catch(() => ctx.reply(lines.join('\n'), opts));
    } else {
      await ctx.reply(lines.join('\n'), opts);
    }
  }

  bot.action('admin_users', async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    await ctx.answerCbQuery();
    await renderAdminUsersMessage(ctx, false);
  });

  bot.action(/^adm_ustatus:(\d+):(active|blocked)$/, async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    const targetId = Number(ctx.match[1]);
    const nextStatus = ctx.match[2];
    await db.updateBotUserStatus(targetId, nextStatus);
    await ctx.answerCbQuery(`User status set to ${nextStatus}`);
    await renderAdminUsersMessage(ctx, true);
  });

  bot.action(/^adm_urole:(\d+):(admin|user)$/, async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    const targetId = Number(ctx.match[1]);
    const nextRole = ctx.match[2];
    await db.updateBotUserRole(targetId, nextRole);
    await ctx.answerCbQuery(`User role set to ${nextRole}`);
    await renderAdminUsersMessage(ctx, true);
  });

  bot.action('admin_accounts', async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    await ctx.answerCbQuery();
    const accounts = await db.listAllAccountsWithUsers();
    if (!accounts.length) return ctx.reply('No G3Q accounts logged in yet.');

    const lines = ['📱 <b>All Logged-in G3Q Accounts:</b>\n'];
    const buttons = [];
    accounts.slice(0, 10).forEach((a, i) => {
      const handle = a.tg_username ? ` (@${escHtml(a.tg_username)})` : '';
      lines.push(
        `${i + 1}. <b>${escHtml(a.name || 'Candidate')}</b> (<code>${escHtml(a.mobile)}</code>)\n` +
          `   Owner: ${escHtml(a.tg_first_name || 'User')}${handle} | Seasons: ${a.sessions_count}`
      );
      const shortName = (a.name || a.mobile).slice(0, 14);
      buttons.push([
        Markup.button.callback(`🌐 Chrome: ${shortName}`, `adm_chrome:${a.id}`),
        Markup.button.callback(`📋 Script: ${shortName}`, `adm_script:${a.id}`),
      ]);
    });
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(buttons),
    });
  });

  bot.action(/^adm_chrome:(\d+)$/, async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    const accountId = Number(ctx.match[1]);
    const account = await db.getG3QAccountById(accountId);
    if (!account) return ctx.answerCbQuery('Account not found.', { show_alert: true });

    await ctx.answerCbQuery('Opening Chrome...');
    try {
      await launchChromeWithAccount(account);
      await ctx.reply(
        `✅ Chrome opened &amp; logged into <b>${escHtml(account.name || account.mobile)}</b> (<code>${escHtml(account.mobile)}</code>)!`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      await ctx.reply(`❌ Could not open Chrome: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.action(/^adm_script:(\d+)$/, async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    const accountId = Number(ctx.match[1]);
    const account = await db.getG3QAccountById(accountId);
    if (!account) return ctx.answerCbQuery('Account not found.', { show_alert: true });

    await ctx.answerCbQuery('Generating console script...');
    const userObj = await resolveG3QUserObject(account);
    const snippet = buildConsoleSnippet(account.token, userObj);
    await ctx.reply(
      `📋 <b>Console Login Script for ${escHtml(account.name || account.mobile)}</b>\nOpen <code>https://quiz.g3q.ai/</code> → F12 → Console → Paste:\n\n<pre>${escHtml(snippet)}</pre>`,
      { parse_mode: 'HTML' }
    );
  });

  bot.action('admin_sessions', async (ctx) => {
    if (ctx.botUser?.role !== 'admin') return ctx.answerCbQuery('Unauthorized', { show_alert: true });
    await ctx.answerCbQuery();
    const sessions = await db.listAllSessionsWithDetails({ limit: 12 });
    if (!sessions.length) return ctx.reply('No quiz sessions yet.');

    const lines = ['📊 <b>Recent Quiz Sessions (All Users):</b>\n'];
    sessions.forEach((s, i) => {
      const icon = s.status === 'submitted' ? '✅' : s.status === 'running' ? '⏳' : '❌';
      const t = s.actual_time_ms ? formatMs(s.actual_time_ms) : formatMs(s.target_time_ms);
      lines.push(
        `${i + 1}. ${icon} <b>${escHtml(s.account_name || s.account_mobile)}</b> (${escHtml(s.tg_first_name || 'User')})\n` +
          `   🎯 ${s.correct_count}/${s.question_count} | ⏱️ <code>${t}</code> | <code>${escHtml(s.status)}</code>`
      );
    });
    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
  });

  // ==================== TEXT STATE HANDLER ====================

  bot.on('text', async (ctx) => {
    const state = userStates.get(ctx.from.id);
    if (!state) return;

    const text = ctx.message.text.trim();

    if (state.step === 'awaiting_mobile') {
      const cleanMobile = g3q.normalizeG3QMobile(text);
      if (!/^\d{10}$/.test(cleanMobile)) {
        return ctx.reply('⚠️ Please enter a valid 10-digit mobile number (or send /cancel).');
      }
      const waitMsg = await ctx.reply(`📤 Sending OTP to <code>${cleanMobile}</code>...`, {
        parse_mode: 'HTML',
      });
      try {
        const otpRes = await g3q.requestOtpLogin(cleanMobile);

        // If G3Q indicates this number is not registered yet
        if (otpRes.case === 'register' || otpRes.case === 'signup' || otpRes.needsSignup) {
          userStates.delete(ctx.from.id);
          return ctx.telegram.editMessageText(
            ctx.chat.id,
            waitMsg.message_id,
            undefined,
            `⚠️ <b>Account Not Found</b>\n\nThe mobile number <code>${cleanMobile}</code> has not created a G3Q account yet.\nPlease create your account on https://quiz.g3q.ai first, then come back and login again.`,
            { parse_mode: 'HTML' }
          );
        }

        const otpToken = otpRes.otp_token || otpRes.otpToken;
        if (!otpToken) {
          throw new Error(otpRes.message || 'G3Q did not return an OTP token.');
        }
        userStates.set(ctx.from.id, {
          step: 'awaiting_otp',
          mobile: cleanMobile,
          otpToken,
          device: otpRes.device,
        });
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          `✅ OTP sent to <code>${escHtml(otpRes.maskedMobile || cleanMobile)}</code>!\n\n🔢 Please reply with the <b>OTP code</b> you received:`,
          { parse_mode: 'HTML' }
        );
      } catch (err) {
        if (isUnregisteredError(err.message, err.status)) {
          userStates.delete(ctx.from.id);
          return ctx.telegram.editMessageText(
            ctx.chat.id,
            waitMsg.message_id,
            undefined,
            `⚠️ <b>Account Not Found</b>\n\nThe mobile number <code>${cleanMobile}</code> has not created a G3Q account yet.\nPlease create your account on https://quiz.g3q.ai first, then come back and login again.`,
            { parse_mode: 'HTML' }
          );
        }
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          `❌ Failed to send OTP: ${escHtml(err.message)}\n\nTry entering your mobile number again or /cancel.`
        );
      }
      return;
    }

    if (state.step === 'awaiting_otp') {
      const otp = text.replace(/\s+/g, '');
      if (!/^\d{4,6}$/.test(otp)) {
        return ctx.reply('⚠️ Please enter a valid 4–6 digit OTP code (or send /cancel).');
      }
      const waitMsg = await ctx.reply('🔐 Verifying OTP...');
      try {
        const verifyRes = await g3q.verifyOtpLogin({
          otpToken: state.otpToken,
          otp,
          device: state.device,
        });

        if (verifyRes.needsSignup && !verifyRes.token) {
          userStates.delete(ctx.from.id);
          return ctx.telegram.editMessageText(
            ctx.chat.id,
            waitMsg.message_id,
            undefined,
            `⚠️ <b>Account Not Found</b>\n\nThe mobile number <code>${escHtml(state.mobile)}</code> has not created a G3Q account yet.\nPlease create your account on https://quiz.g3q.ai first, then come back and login again.`,
            { parse_mode: 'HTML' }
          );
        }

        if (!verifyRes.token) {
          throw new Error(verifyRes.message || 'OTP verification failed without token.');
        }

        await g3q.enrollAuthDevice(verifyRes.token, verifyRes.device);
        const playStatus = await g3q.getUserPlayStatus(verifyRes.token);
        const u = verifyRes.user || playStatus?.user || {};
        const jwtPayload = g3q.decodeJwtPayload(verifyRes.token) || {};

        const savedAccount = await db.upsertG3QAccount({
          telegramUserId: ctx.botUser.id,
          g3qUserId: u.id || jwtPayload.sub || jwtPayload.userId || null,
          name: u.name || u.fullName || 'Candidate',
          mobile: state.mobile,
          role: u.role || 'citizen',
          district: u.district?.name || u.districtName || null,
          taluka: u.taluka?.name || u.talukaName || null,
          institute: u.institute?.name || u.instituteName || null,
          grade: u.grade?.name || u.gradeName || null,
          token: verifyRes.token,
          alreadyPlayed: Boolean(playStatus?.alreadyPlayed),
        });

        // Sync existing G3Q seasons for this account into PostgreSQL so admin sees all seasons immediately
        if (Array.isArray(playStatus?.sessions) && playStatus.sessions.length > 0) {
          await db.syncG3QSessionsForAccount({
            telegramUserId: ctx.botUser.id,
            g3qAccountId: savedAccount.id,
            sessions: playStatus.sessions,
          }).catch(() => {});
        }

        userStates.delete(ctx.from.id);

        const msg = [
          '✅ <b>Login Successful!</b>',
          '',
          `👤 <b>Name:</b> ${escHtml(savedAccount.name)}`,
          `📱 <b>Mobile:</b> <code>${escHtml(savedAccount.mobile)}</code>`,
          savedAccount.district ? `📍 <b>District:</b> ${escHtml(savedAccount.district)}` : null,
          savedAccount.already_played ? '🏁 <b>Status:</b> Already Played This Week' : '🟢 <b>Status:</b> Ready to Play',
        ]
          .filter(Boolean)
          .join('\n');

        await ctx.telegram.editMessageText(ctx.chat.id, waitMsg.message_id, undefined, msg, {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('🚀 Start Quiz Now', 'start_quiz_now')],
          ]),
        });
      } catch (err) {
        if (isUnregisteredError(err.message, err.status)) {
          userStates.delete(ctx.from.id);
          return ctx.telegram.editMessageText(
            ctx.chat.id,
            waitMsg.message_id,
            undefined,
            `⚠️ <b>Account Not Found</b>\n\nThe mobile number <code>${escHtml(state.mobile)}</code> has not created a G3Q account yet.\nPlease create your account on https://quiz.g3q.ai first, then come back and login again.`,
            { parse_mode: 'HTML' }
          );
        }
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          waitMsg.message_id,
          undefined,
          `❌ OTP verification failed: ${escHtml(err.message)}\n\nPlease re-enter the OTP or send /cancel.`
        );
      }
      return;
    }

    if (state.step === 'awaiting_admin_timer' && ctx.botUser?.role === 'admin') {
      const parts = text.split(/[\s,-]+/).map(Number);
      if (parts.length < 2 || parts.some((n) => isNaN(n) || n < 1)) {
        return ctx.reply('⚠️ Invalid format. Send two numbers in seconds, e.g. <code>50 60</code>.', {
          parse_mode: 'HTML',
        });
      }
      const minMs = Math.round(Math.min(parts[0], parts[1]) * 1000);
      const maxMs = Math.round(Math.max(parts[0], parts[1]) * 1000);
      const updated = await db.setSubmitTimeRange(minMs, maxMs);
      userStates.delete(ctx.from.id);
      await ctx.reply(
        `✅ Random submit time range updated to <b>${(updated.minMs / 1000).toFixed(1)}s – ${(updated.maxMs / 1000).toFixed(1)}s</b>.`,
        { parse_mode: 'HTML' }
      );
    }
  });

  bot.catch((err) => {
    console.error('[Telegraf Error]', err.message);
  });

  return bot;
}

if (require.main === module) {
  const token = process.env.BOT_TOKEN;
  if (!token || token === 'YOUR_TELEGRAM_BOT_TOKEN_HERE') {
    console.error('[Bot] BOT_TOKEN is not configured in .env');
    process.exit(1);
  }
  const bot = createBot(token);
  bot.launch().then(() => console.log('[Bot] Telegram Bot started!'));
  process.once('SIGINT', () => bot.stop('SIGINT'));
  process.once('SIGTERM', () => bot.stop('SIGTERM'));
}

module.exports = { createBot };
