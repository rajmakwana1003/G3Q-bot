const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { decodeJwtPayload } = require('./g3qClient');

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function resolveG3QUserObject(account) {
  const jwt = decodeJwtPayload(account.token) || {};
  let userObj = {
    id: account.g3q_user_id || jwt.id || jwt.sub || 'g3q_user',
    name: account.name || 'Candidate',
    mobile: account.mobile,
    role: account.role || jwt.role || 'citizen',
    isActive: true,
  };

  for (const endpoint of ['https://api.g3q.ai/api/users/me', 'https://api.g3q.ai/api/auth/me']) {
    try {
      const res = await fetch(endpoint, {
        headers: {
          Authorization: `Bearer ${account.token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const liveUser = data?.user || (data?.id ? data : null);
        if (liveUser) {
          userObj = { ...userObj, ...liveUser };
          break;
        }
      }
    } catch {
      // Fallback to stored profile
    }
  }

  return userObj;
}

function buildConsoleSnippet(token, userObj) {
  const safeUser = {
    id: userObj.id || 'g3q_user',
    name: userObj.name || 'Candidate',
    role: userObj.role || 'citizen',
    mobile: userObj.mobile || null,
    district: userObj.district || null,
    taluka: userObj.taluka || null,
    institute: userObj.institute || null,
    grade: userObj.grade || null,
    isActive: userObj.isActive !== false,
  };
  return `(async () => {
  const token = ${JSON.stringify(token)};
  let user = ${JSON.stringify(safeUser)};

  // 1. Fetch live profile from official G3Q API
  try {
    const res = await fetch('https://api.g3q.ai/api/users/me', {
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json'
      }
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.user) user = { ...user, ...data.user };
      else if (data && data.id) user = { ...user, ...data };
    }
  } catch (e) {}

  // 2. Inject into G3Q Zustand LocalStorage Session (Key: ggq:v1:session)
  const sessionPayload = {
    state: {
      user: user,
      token: token,
      isAuthenticated: true
    },
    version: 0
  };

  localStorage.setItem('ggq:v1:session', JSON.stringify(sessionPayload));
  localStorage.setItem('token', token);
  localStorage.setItem('ggq:v1:language', JSON.stringify({ state: { language: 'en' }, version: 0 }));

  // 3. Set fallback cookies
  document.cookie = 'token=' + token + '; path=/; max-age=31536000; SameSite=Lax';
  document.cookie = 'auth_token=' + token + '; path=/; max-age=31536000; SameSite=Lax';

  console.log('%c✓ G3Q Login Successful for ' + (user.name || user.id) + '!', 'color: #10b981; font-weight: bold; font-size: 16px;');

  // 4. Redirect to home quiz page
  window.location.href = 'https://quiz.g3q.ai/';
})();`;
}

async function launchChromeWithAccount(account) {
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    throw new Error('Google Chrome or Microsoft Edge was not found on this PC.');
  }

  const userObj = await resolveG3QUserObject(account);
  const profileDir = path.join(__dirname, '..', '..', '.chrome-profiles', `acc_${account.id}`);
  fs.mkdirSync(profileDir, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath,
    headless: false,
    defaultViewport: null,
    userDataDir: profileDir,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--start-maximized',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());

  // Navigate to quiz.g3q.ai so localStorage origin matches
  await page.goto('https://quiz.g3q.ai/', { waitUntil: 'domcontentloaded', timeout: 25000 });

  const sessionPayload = JSON.stringify({
    state: {
      user: userObj,
      token: account.token,
      isAuthenticated: true,
    },
    version: 0,
  });

  await page.evaluate(
    (payloadStr, tok) => {
      localStorage.setItem('ggq:v1:session', payloadStr);
      localStorage.setItem('token', tok);
      localStorage.setItem('ggq:v1:language', JSON.stringify({ state: { language: 'en' }, version: 0 }));
      document.cookie = `token=${tok}; path=/; max-age=31536000; SameSite=Lax`;
      document.cookie = `auth_token=${tok}; path=/; max-age=31536000; SameSite=Lax`;
    },
    sessionPayload,
    account.token
  );

  await page.goto('https://quiz.g3q.ai/', { waitUntil: 'domcontentloaded', timeout: 25000 });

  // Disconnect Puppeteer so the Chrome window stays open independently for the user
  browser.disconnect();

  return { user: userObj, browserPath: executablePath };
}

module.exports = {
  launchChromeWithAccount,
  resolveG3QUserObject,
  buildConsoleSnippet,
};
