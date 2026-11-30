const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const express = require('express');
const cors = require('cors');
const db = require('./db/queries');
const {
  launchChromeWithAccount,
  resolveG3QUserObject,
  buildConsoleSnippet,
} = require('./services/chromeLauncher');

function createAdminApp() {
  const app = express();
  app.use(cors());
  app.use(express.json());

  // Health check endpoint for cloud platforms & uptime monitors
  app.get('/health', (req, res) => {
    res.json({ ok: true, status: 'running', timestamp: new Date().toISOString() });
  });

  // Optional Basic Auth when ADMIN_PASSWORD is set (recommended for public cloud deployment)
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminPassword) {
    app.use((req, res, next) => {
      const auth = req.headers.authorization || '';
      if (auth.startsWith('Basic ')) {
        const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
        const [, pass] = decoded.split(':');
        if (pass === adminPassword) return next();
      }
      res.setHeader('WWW-Authenticate', 'Basic realm="G3Q Bot Admin"');
      return res.status(401).send('Authentication required');
    });
  }

  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Overview stats
  app.get('/api/overview', async (req, res) => {
    try {
      const stats = await db.getDashboardStats();
      res.json({ success: true, ...stats });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // Timer range settings
  app.get('/api/settings/timer', async (req, res) => {
    try {
      const range = await db.getSubmitTimeRange();
      res.json({ success: true, range });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/settings/timer', async (req, res) => {
    try {
      const { minSec, maxSec, minMs, maxMs } = req.body;
      const resolvedMinMs = minMs !== undefined ? Number(minMs) : Math.round(Number(minSec) * 1000);
      const resolvedMaxMs = maxMs !== undefined ? Number(maxMs) : Math.round(Number(maxSec) * 1000);

      if (isNaN(resolvedMinMs) || isNaN(resolvedMaxMs) || resolvedMinMs < 1000 || resolvedMaxMs < resolvedMinMs) {
        return res.status(400).json({
          success: false,
          message: 'Please provide valid min and max times (min >= 1s, max >= min).',
        });
      }

      const range = await db.setSubmitTimeRange(resolvedMinMs, resolvedMaxMs);
      res.json({ success: true, range });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // Users
  app.get('/api/users', async (req, res) => {
    try {
      const users = await db.listAllBotUsersWithStats();
      res.json({ success: true, users });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/users/:id/role', async (req, res) => {
    try {
      const user = await db.updateBotUserRole(Number(req.params.id), req.body.role);
      if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
      res.json({ success: true, user });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/users/:id/status', async (req, res) => {
    try {
      const user = await db.updateBotUserStatus(Number(req.params.id), req.body.status);
      if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
      res.json({ success: true, user });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/users/:id/accounts', async (req, res) => {
    try {
      const accounts = await db.listAccountsForUser(Number(req.params.id));
      res.json({ success: true, accounts });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/users/:id/sessions', async (req, res) => {
    try {
      const sessions = await db.listSessionsForUser(Number(req.params.id));
      res.json({ success: true, sessions });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // Accounts
  app.get('/api/accounts', async (req, res) => {
    try {
      const accounts = await db.listAllAccountsWithUsers();
      res.json({ success: true, accounts });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/accounts/:id/sessions', async (req, res) => {
    try {
      const sessions = await db.listSessionsForAccount(Number(req.params.id));
      res.json({ success: true, sessions });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/accounts/:id/chrome-login', async (req, res) => {
    try {
      const account = await db.getG3QAccountById(Number(req.params.id));
      if (!account) return res.status(404).json({ success: false, message: 'Account not found.' });
      if (!account.token) return res.status(400).json({ success: false, message: 'Account has no saved token.' });

      const result = await launchChromeWithAccount(account);
      res.json({
        success: true,
        message: `Chrome opened and logged into ${account.name || account.mobile}`,
        user: result.user,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/accounts/:id/chrome-snippet', async (req, res) => {
    try {
      const account = await db.getG3QAccountById(Number(req.params.id));
      if (!account) return res.status(404).json({ success: false, message: 'Account not found.' });
      const userObj = await resolveG3QUserObject(account);
      const snippet = buildConsoleSnippet(account.token, userObj);
      res.json({
        success: true,
        snippet,
        token: account.token,
        account: { id: account.id, name: account.name, mobile: account.mobile },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/accounts/:id', async (req, res) => {
    try {
      await db.deleteG3QAccount(Number(req.params.id));
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // Sessions ("Seasons")
  app.get('/api/sessions', async (req, res) => {
    try {
      const { status, userId, accountId, limit } = req.query;
      const sessions = await db.listAllSessionsWithDetails({
        status: status || null,
        userId: userId ? Number(userId) : null,
        accountId: accountId ? Number(accountId) : null,
        limit: limit ? Number(limit) : 150,
      });
      res.json({ success: true, sessions });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // SPA fallback
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || process.env.ADMIN_PORT) || 4000;
  const app = createAdminApp();
  app.listen(port, '0.0.0.0', () => {
    console.log(`[Admin UI] Running on port ${port}`);
  });
}

module.exports = { createAdminApp };
