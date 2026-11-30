const state = {
  users: [],
  accounts: [],
  sessions: [],
  selectedUserId: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg, isError = false) {
  const toast = $('toast');
  toast.textContent = msg;
  toast.className = `toast ${isError ? 'error' : ''}`;
  setTimeout(() => {
    toast.classList.add('hidden');
  }, 3200);
}

function fmtSec(ms) {
  if (!ms) return '0.00s';
  return `${(Number(ms) / 1000).toFixed(2)}s`;
}

function fmtDate(dt) {
  if (!dt) return '—';
  return new Date(dt).toLocaleString();
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok || data.success === false) {
    throw new Error(data.message || 'Request failed');
  }
  return data;
}

async function loadOverview() {
  const data = await api('/api/overview');
  $('statTotalUsers').textContent = data.users.total_users;
  $('statActiveUsers').textContent = `${data.users.active_users} active • ${data.users.admin_users} admins`;
  $('statTotalAccounts').textContent = data.accounts.total_accounts;
  $('statPlayedAccounts').textContent = `${data.accounts.played_accounts} played`;
  $('statTotalSessions').textContent = data.sessions.total_sessions;
  $('statSubmittedSessions').textContent = `${data.sessions.submitted_sessions} submitted • ${data.sessions.failed_sessions} failed`;
  $('statAvgTime').textContent = fmtSec(data.sessions.avg_time_ms);

  const minS = (data.submitTimeRange.minMs / 1000).toFixed(1);
  const maxS = (data.submitTimeRange.maxMs / 1000).toFixed(1);
  $('statActiveWindow').textContent = `Window: ${minS}s – ${maxS}s`;
  $('currentRangeBadge').textContent = `${minS}s — ${maxS}s`;
  $('minSecInput').value = minS;
  $('maxSecInput').value = maxS;
}

async function loadUsers() {
  const data = await api('/api/users');
  state.users = data.users;
  renderUsersList();
  if (state.selectedUserId) {
    const stillExists = state.users.find((u) => u.id === state.selectedUserId);
    if (stillExists) {
      await selectUser(state.selectedUserId);
    }
  }
}

function renderUsersList() {
  const q = $('userSearchInput').value.trim().toLowerCase();
  const filtered = state.users.filter((u) => {
    if (!q) return true;
    const hay = `${u.first_name || ''} ${u.last_name || ''} ${u.username || ''} ${u.telegram_id}`.toLowerCase();
    return hay.includes(q);
  });

  const container = $('usersList');
  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state"><p>No Telegram users found.</p></div>`;
    return;
  }

  container.innerHTML = filtered
    .map((u) => {
      const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Telegram User';
      const selectedClass = u.id === state.selectedUserId ? 'selected' : '';
      return `
        <div class="user-item ${selectedClass}" onclick="selectUser(${u.id})">
          <div class="user-item-top">
            <span class="user-name">${esc(fullName)} ${u.username ? `<span class="muted">@${esc(u.username)}</span>` : ''}</span>
            <div class="inline-actions">
              <span class="badge badge-${u.role}">${u.role}</span>
              <span class="badge badge-${u.status}">${u.status}</span>
            </div>
          </div>
          <div class="user-meta">
            <span class="mono">ID: ${u.telegram_id}</span>
            <span>📱 ${u.accounts_count} accounts</span>
            <span>📊 ${u.sessions_count} seasons</span>
          </div>
        </div>
      `;
    })
    .join('');
}

window.selectUser = async function selectUser(userId) {
  state.selectedUserId = userId;
  renderUsersList();

  const user = state.users.find((u) => u.id === userId);
  if (!user) return;

  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Telegram User';
  $('explorerDetailTitle').textContent = `${fullName} ${user.username ? `(@${user.username})` : ''}`;
  $('explorerDetailSub').textContent = `Telegram ID: ${user.telegram_id} • Joined: ${fmtDate(user.created_at)}`;

  $('explorerUserActions').innerHTML = `
    <button class="btn btn-sm btn-ghost" onclick="toggleUserRole(${user.id}, '${user.role === 'admin' ? 'user' : 'admin'}')">
      ${user.role === 'admin' ? 'Demote to User' : 'Promote to Admin'}
    </button>
    <button class="btn btn-sm ${user.status === 'blocked' ? 'btn-success' : 'btn-danger'}" onclick="toggleUserStatus(${user.id}, '${user.status === 'blocked' ? 'active' : 'blocked'}')">
      ${user.status === 'blocked' ? 'Unblock User' : 'Block User'}
    </button>
  `;

  const area = $('explorerAccountsArea');
  area.innerHTML = `<div class="empty-state"><p>Loading accounts &amp; seasons...</p></div>`;

  const [accRes, sessRes] = await Promise.all([
    api(`/api/users/${userId}/accounts`),
    api(`/api/users/${userId}/sessions`),
  ]);

  if (!accRes.accounts.length) {
    area.innerHTML = `<div class="empty-state"><div class="empty-icon">📭</div><p>This user has not logged into any G3Q accounts yet.</p></div>`;
    return;
  }

  const totalSeasons = sessRes.sessions.length;
  const submittedSeasons = sessRes.sessions.filter((s) => s.status === 'submitted').length;
  const perfectScores = sessRes.sessions.filter(
    (s) => s.status === 'submitted' && Number(s.correct_count) === Number(s.question_count)
  ).length;

  const summaryHtml = `
    <div class="user-summary-strip">
      <div class="summary-pill">
        <div class="label">Quizzes Played</div>
        <div class="val accent-emerald">${submittedSeasons}</div>
      </div>
      <div class="summary-pill">
        <div class="label">Total Seasons</div>
        <div class="val">${totalSeasons}</div>
      </div>
      <div class="summary-pill">
        <div class="label">G3Q Accounts</div>
        <div class="val accent-cyan">${accRes.accounts.length}</div>
      </div>
      <div class="summary-pill">
        <div class="label">Perfect 15/15</div>
        <div class="val accent-amber">${perfectScores}</div>
      </div>
    </div>
  `;

  area.innerHTML =
    summaryHtml +
    accRes.accounts
      .map((acc) => {
        const accSessions = sessRes.sessions.filter((s) => s.g3q_account_id === acc.id);
        const accPlayedCount = accSessions.filter((s) => s.status === 'submitted').length;
        const seasonsHtml = accSessions.length
          ? accSessions
              .map(
                (s) => `
              <div class="season-row">
                <div>
                  <strong class="mono">#${esc(s.session_id)}</strong>
                  <span class="muted">• Week ${s.week}</span>
                </div>
                <div>🎯 <strong>${s.correct_count}/${s.question_count}</strong> (${s.percentage}%)</div>
                <div class="mono">⏱️ ${fmtSec(s.actual_time_ms || s.target_time_ms)}</div>
                <div>${s.certificate_id ? `<span class="mono">🏅 ${esc(s.certificate_id)}</span>` : '<span class="muted">No cert</span>'}</div>
                <div><span class="badge badge-${s.status}">${s.status}</span></div>
                <div class="muted">${fmtDate(s.started_at)}</div>
              </div>
            `
              )
              .join('')
          : `<div class="muted" style="font-size:0.8rem;">No quiz seasons played on this account yet.</div>`;

        return `
        <div class="account-card">
          <div class="account-card-head">
            <div>
              <strong>${esc(acc.name || 'Candidate')}</strong>
              <span class="mono muted" style="margin-left:8px;">📱 ${esc(acc.mobile)}</span>
              ${acc.is_active ? '<span class="badge badge-active" style="margin-left:8px;">Active</span>' : ''}
              ${acc.already_played ? '<span class="badge badge-played" style="margin-left:6px;">Played</span>' : '<span class="badge badge-ready" style="margin-left:6px;">Ready</span>'}
              <div class="muted" style="font-size:0.78rem; margin-top:4px;">
                ${acc.district ? `📍 ${esc(acc.district)}${acc.taluka ? `, ${esc(acc.taluka)}` : ''} • ` : ''}
                🎯 <strong>${accPlayedCount}</strong> quiz(zes) played • 📊 <strong>${accSessions.length}</strong> total season(s)
              </div>
            </div>
            <div class="inline-actions">
              <button class="btn btn-sm btn-primary" onclick="loginInChrome(${acc.id}, this)">🌐 Login in Chrome</button>
              <button class="btn btn-sm btn-ghost" onclick="copyChromeSnippet(${acc.id})">📋 Console / Cookies</button>
            </div>
          </div>
          <div class="seasons-mini-list">
            ${seasonsHtml}
          </div>
        </div>
      `;
      })
      .join('');
};

window.toggleUserRole = async function toggleUserRole(userId, nextRole) {
  try {
    await api(`/api/users/${userId}/role`, {
      method: 'PATCH',
      body: JSON.stringify({ role: nextRole }),
    });
    showToast(`User role updated to ${nextRole}`);
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
};

window.toggleUserStatus = async function toggleUserStatus(userId, nextStatus) {
  try {
    await api(`/api/users/${userId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus }),
    });
    showToast(`User status updated to ${nextStatus}`);
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
};

async function loadAccounts() {
  const data = await api('/api/accounts');
  state.accounts = data.accounts;
  renderAccountsTable();
}

function renderAccountsTable() {
  const q = $('accountSearchInput').value.trim().toLowerCase();
  const filtered = state.accounts.filter((a) => {
    if (!q) return true;
    const hay = `${a.name || ''} ${a.mobile} ${a.district || ''} ${a.tg_first_name || ''} ${a.tg_username || ''}`.toLowerCase();
    return hay.includes(q);
  });

  const body = $('allAccountsBody');
  if (!filtered.length) {
    body.innerHTML = `<tr><td colspan="7" class="empty-state">No G3Q accounts found.</td></tr>`;
    return;
  }

  body.innerHTML = filtered
    .map(
      (a) => `
      <tr>
        <td><strong>${esc(a.name || 'Candidate')}</strong></td>
        <td class="mono">${esc(a.mobile)}</td>
        <td>${esc(a.tg_first_name || 'User')} ${a.tg_username ? `<span class="muted">@${esc(a.tg_username)}</span>` : ''}</td>
        <td>${esc(a.district || '—')}${a.taluka ? `, ${esc(a.taluka)}` : ''}</td>
        <td>${a.already_played ? '<span class="badge badge-played">Played</span>' : '<span class="badge badge-ready">Ready</span>'}</td>
        <td class="mono">${a.sessions_count}</td>
        <td>
          <div class="inline-actions">
            <button class="btn btn-sm btn-primary" onclick="loginInChrome(${a.id}, this)">🌐 Chrome Login</button>
            <button class="btn btn-sm btn-ghost" onclick="copyChromeSnippet(${a.id})">📋 Console / Cookies</button>
            <button class="btn btn-sm btn-ghost" onclick="openAccountSeasonsModal(${a.id}, '${esc(a.name || a.mobile)}', '${esc(a.mobile)}')">View Seasons</button>
            <button class="btn btn-sm btn-danger" onclick="deleteAccount(${a.id})">Delete</button>
          </div>
        </td>
      </tr>
    `
    )
    .join('');
}

window.openAccountSeasonsModal = async function openAccountSeasonsModal(accountId, name, mobile) {
  $('modalTitle').textContent = `Seasons for ${name}`;
  $('modalSub').textContent = `Mobile: ${mobile}`;
  $('modalBody').innerHTML = `<div class="empty-state"><p>Loading seasons...</p></div>`;
  $('modalBackdrop').classList.remove('hidden');

  try {
    const data = await api(`/api/accounts/${accountId}/sessions`);
    if (!data.sessions.length) {
      $('modalBody').innerHTML = `<div class="empty-state"><p>No quiz seasons recorded for this account yet.</p></div>`;
      return;
    }
    $('modalBody').innerHTML = data.sessions
      .map(
        (s) => `
        <div class="season-row">
          <div><strong class="mono">#${esc(s.session_id)}</strong> <span class="muted">Week ${s.week}</span></div>
          <div>🎯 <strong>${s.correct_count}/${s.question_count}</strong> (${s.percentage}%)</div>
          <div class="mono">⏱️ ${fmtSec(s.actual_time_ms || s.target_time_ms)}</div>
          <div class="mono muted">${s.configured_min_ms ? `${(s.configured_min_ms / 1000).toFixed(1)}s–${(s.configured_max_ms / 1000).toFixed(1)}s` : '—'}</div>
          <div>${s.certificate_id ? `<span class="mono">🏅 ${esc(s.certificate_id)}</span>` : '—'}</div>
          <div><span class="badge badge-${s.status}">${s.status}</span></div>
          <div class="muted">${fmtDate(s.started_at)}</div>
        </div>
      `
      )
      .join('');
  } catch (err) {
    $('modalBody').innerHTML = `<div class="empty-state"><p>${esc(err.message)}</p></div>`;
  }
};

window.loginInChrome = async function loginInChrome(accountId, btnEl) {
  const origText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '⏳ Opening...';
  }
  try {
    const data = await api(`/api/accounts/${accountId}/chrome-login`, { method: 'POST' });
    showToast(data.message || 'Chrome opened & logged in!');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = origText;
    }
  }
};

window.copyChromeSnippet = async function copyChromeSnippet(accountId) {
  try {
    const data = await api(`/api/accounts/${accountId}/chrome-snippet`);
    $('modalTitle').textContent = `Chrome Console Login — ${data.account?.name || data.account?.mobile || 'Account'}`;
    $('modalSub').textContent = 'Open https://quiz.g3q.ai/ in Chrome → Press F12 → Console → Paste & press Enter';
    $('modalBody').innerHTML = `
      <div style="display:flex; flex-direction:column; gap:12px;">
        <p class="muted" style="font-size:0.83rem;">
          This script injects both <code>localStorage['ggq:v1:session']</code> and auth cookies directly into <code>quiz.g3q.ai</code> for instant login:
        </p>
        <textarea id="snippetTextarea" readonly rows="5" style="width:100%; background:#070b14; color:#34d399; border:1px solid rgba(148,163,184,0.2); border-radius:10px; padding:12px; font-family:'JetBrains Mono',monospace; font-size:0.78rem; resize:vertical;">${esc(data.snippet)}</textarea>
        <div class="inline-actions">
          <button class="btn btn-primary" onclick="navigator.clipboard.writeText(document.getElementById('snippetTextarea').value).then(() => showToast('Console script copied!'))">📋 Copy Console Script</button>
          <button class="btn btn-ghost" onclick="navigator.clipboard.writeText(${JSON.stringify(data.token)}).then(() => showToast('Bearer token copied!'))">🔑 Copy Token Only</button>
          <a href="https://quiz.g3q.ai/" target="_blank" rel="noopener" class="btn btn-ghost" style="text-decoration:none;">🌐 Open quiz.g3q.ai</a>
        </div>
      </div>
    `;
    $('modalBackdrop').classList.remove('hidden');
    navigator.clipboard.writeText(data.snippet).then(() => showToast('Console script copied to clipboard!')).catch(() => {});
  } catch (err) {
    showToast(err.message, true);
  }
};

window.deleteAccount = async function deleteAccount(accountId) {
  if (!confirm('Remove this G3Q account and its session history?')) return;
  try {
    await api(`/api/accounts/${accountId}`, { method: 'DELETE' });
    showToast('Account removed');
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
};

async function loadSessions() {
  const status = $('sessionStatusFilter').value;
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  const data = await api(`/api/sessions${qs}`);
  state.sessions = data.sessions;
  renderSessionsTable();
}

function renderSessionsTable() {
  const q = $('sessionSearchInput').value.trim().toLowerCase();
  const filtered = state.sessions.filter((s) => {
    if (!q) return true;
    const hay = `${s.session_id} ${s.account_name || ''} ${s.account_mobile || ''} ${s.tg_first_name || ''} ${s.tg_username || ''} ${s.certificate_id || ''}`.toLowerCase();
    return hay.includes(q);
  });

  const body = $('allSessionsBody');
  if (!filtered.length) {
    body.innerHTML = `<tr><td colspan="9" class="empty-state">No quiz seasons found.</td></tr>`;
    return;
  }

  body.innerHTML = filtered
    .map((s) => {
      const win = s.configured_min_ms
        ? `${(s.configured_min_ms / 1000).toFixed(1)}s – ${(s.configured_max_ms / 1000).toFixed(1)}s`
        : '—';
      return `
        <tr>
          <td class="mono">#${esc(s.session_id)}<div class="muted" style="font-size:0.75rem;">Week ${s.week}</div></td>
          <td><strong>${esc(s.account_name || 'Candidate')}</strong><div class="mono muted" style="font-size:0.76rem;">${esc(s.account_mobile || '—')}</div></td>
          <td>${esc(s.tg_first_name || 'User')} ${s.tg_username ? `<span class="muted">@${esc(s.tg_username)}</span>` : ''}</td>
          <td><strong>${s.correct_count}/${s.question_count}</strong> (${s.percentage}%)</td>
          <td class="mono">${fmtSec(s.actual_time_ms || s.target_time_ms)}</td>
          <td class="mono muted">${win}</td>
          <td class="mono">${esc(s.certificate_id || '—')}</td>
          <td><span class="badge badge-${s.status}">${s.status}</span></td>
          <td class="muted">${fmtDate(s.started_at)}</td>
        </tr>
      `;
    })
    .join('');
}

async function saveTimerRange(minSec, maxSec) {
  try {
    const data = await api('/api/settings/timer', {
      method: 'POST',
      body: JSON.stringify({ minSec: Number(minSec), maxSec: Number(maxSec) }),
    });
    const minS = (data.range.minMs / 1000).toFixed(1);
    const maxS = (data.range.maxMs / 1000).toFixed(1);
    $('currentRangeBadge').textContent = `${minS}s — ${maxS}s`;
    $('statActiveWindow').textContent = `Window: ${minS}s – ${maxS}s`;
    $('minSecInput').value = minS;
    $('maxSecInput').value = maxS;
    showToast(`Random submit window saved: ${minS}s – ${maxS}s`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshAll() {
  await Promise.all([loadOverview(), loadUsers(), loadAccounts(), loadSessions()]);
}

// Event Listeners
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    saveTimerRange(chip.dataset.min, chip.dataset.max);
  });
});

$('saveTimerBtn').addEventListener('click', () => {
  saveTimerRange($('minSecInput').value, $('maxSecInput').value);
});

$('refreshBtn').addEventListener('click', () => {
  refreshAll().then(() => showToast('Dashboard refreshed'));
});

$('userSearchInput').addEventListener('input', renderUsersList);
$('accountSearchInput').addEventListener('input', renderAccountsTable);
$('sessionSearchInput').addEventListener('input', renderSessionsTable);
$('sessionStatusFilter').addEventListener('change', loadSessions);

$('closeModalBtn').addEventListener('click', () => $('modalBackdrop').classList.add('hidden'));
$('modalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('modalBackdrop')) $('modalBackdrop').classList.add('hidden');
});

// Initial load + 12s auto-refresh
refreshAll().catch((err) => showToast(err.message, true));
setInterval(() => {
  refreshAll().catch(() => {});
}, 12000);
