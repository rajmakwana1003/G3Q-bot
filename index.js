const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { initDatabase } = require('./src/db/init');
const { createAdminApp } = require('./src/adminServer');
const { createBot } = require('./src/bot');

async function main() {
  // 1. Ensure Neon PostgreSQL schema & default settings exist
  await initDatabase();

  // 2. Start Aesthetic Admin Web UI
  const port = Number(process.env.PORT || process.env.ADMIN_PORT) || 4000;
  const app = createAdminApp();
  app.listen(port, '0.0.0.0', () => {
    console.log(`[Admin UI] Aesthetic Dashboard running on port ${port}`);
  });

  // 3. Start Telegram Bot if BOT_TOKEN is configured
  const botToken = process.env.BOT_TOKEN;
  if (!botToken || botToken === 'YOUR_TELEGRAM_BOT_TOKEN_HERE') {
    console.warn(
      '[Bot] BOT_TOKEN is not set in telegram-bot/.env — Admin Web UI is running, but Telegram Bot polling is skipped until you add your BOT_TOKEN.'
    );
    return;
  }

  const bot = createBot(botToken);
  await bot.launch();
  console.log('[Bot] Telegram Bot is live and polling!');

  const shutdown = (sig) => {
    console.log(`\n[System] Shutting down (${sig})...`);
    bot.stop(sig);
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Startup Error]', err);
  process.exit(1);
});
