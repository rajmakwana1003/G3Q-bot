# 🚀 Free Cloud Deployment Guide — G3Q Telegram Bot & Admin UI

Your `telegram-bot` folder is ready for free cloud hosting. Both the **Telegram Bot** and the **Admin Web Dashboard** run together in a single Node.js process (`node index.js`), connected to your **Neon PostgreSQL** database.

---

## Option 1: Render.com (Free Web Service — Recommended)

1. **Push `telegram-bot/` to a private GitHub repository**:
   ```bash
   cd d:\Rahul\G#Q\telegram-bot
   git init
   git add .
   git commit -m "Initial G3Q Telegram Bot"
   git branch -M main
   git remote add origin https://github.com/YOUR_USERNAME/g3q-telegram-bot.git
   git push -u origin main
   ```
   *(Your `.env` is ignored by `.gitignore`, so your secrets stay safe.)*

2. **Create Web Service on [Render.com](https://render.com)**:
   - Click **New + → Web Service** → Connect your GitHub repo.
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `node index.js`
   - **Instance Type**: `Free`

3. **Add Environment Variables in Render**:
   - `DATABASE_URL` = your Neon PostgreSQL URL
   - `BOT_TOKEN` = your Telegram BotFather token
   - `ADMIN_TELEGRAM_IDS` = your numeric Telegram user ID
   - `ADMIN_PASSWORD` = any password to lock your public Admin Web UI (username can be anything, e.g. `admin`)

4. **Keep the Free Bot Awake 24/7**:
   - Render's free tier sleeps after 15 minutes of no HTTP traffic.
   - Create a free monitor on **[UptimeRobot.com](https://uptimerobot.com)** or **[cron-job.org](https://cron-job.org)** to ping:
     `https://your-service-name.onrender.com/health` every **10 minutes**.

---

## Option 2: Koyeb (Free Tier — No Credit Card)

1. Push `telegram-bot/` to GitHub (same as above).
2. Go to **[Koyeb.com](https://www.koyeb.com)** → **Create Service → GitHub**.
3. Select your repo, keep **Builder: Buildpack**, **Run command**: `node index.js`.
4. Add the same 4 Environment Variables (`DATABASE_URL`, `BOT_TOKEN`, `ADMIN_TELEGRAM_IDS`, `ADMIN_PASSWORD`).
5. Deploy! Your Admin UI will be live at `https://<your-app>.koyeb.app` and your Telegram Bot will stay online.

---

## Notes for Cloud Usage
- **Chrome Login**: On cloud Linux servers, use the **📋 Console / Cookies** button in the Admin UI to copy the login script and paste it into Chrome DevTools Console on `https://quiz.g3q.ai/`. (Direct **🌐 Login in Chrome** works when running locally on your Windows PC.)
- **Database**: Your Neon PostgreSQL database is already cloud-hosted, so all users, accounts, and quiz seasons sync automatically.
