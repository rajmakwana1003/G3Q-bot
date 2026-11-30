const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API_BASE_URL = 'https://api.g3q.ai/api';
const QUIZ_BASE_URL = 'https://quiz.g3q.ai/api';
const CURRENT_ACTIVE_WEEK = 4;

const OTP_ORIGIN_HEADERS = {
  Origin: 'https://quiz.g3q.ai',
  Referer: 'https://quiz.g3q.ai/',
};

const QUESTIONS_DB_PATH = path.join(__dirname, '..', '..', 'data', 'questions_db.json');
let cachedQuestionsDb = null;

function loadQuestionsDb() {
  if (cachedQuestionsDb) return cachedQuestionsDb;
  try {
    if (fs.existsSync(QUESTIONS_DB_PATH)) {
      const raw = JSON.parse(fs.readFileSync(QUESTIONS_DB_PATH, 'utf8'));
      cachedQuestionsDb = Array.isArray(raw) ? raw : Object.values(raw || {});
      return cachedQuestionsDb;
    }
  } catch (e) {
    console.warn('[G3Q Client] Could not load questions_db.json:', e.message);
  }
  cachedQuestionsDb = [];
  return cachedQuestionsDb;
}

function normalizePromptText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^\w\u0A80-\u0AFF\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findAnswerForQuestion(q) {
  // 1. Check if server already included answer
  if (q.answer) {
    if (q.answer.mode === 'single') return [String(q.answer.value).toLowerCase()];
    if (q.answer.mode === 'map') return q.answer.value;
    if (q.answer.mode === 'sequence') return q.answer.value;
    if (q.answer.value !== undefined) return q.answer.value;
  }
  if (q.suggestedAnswer) return q.suggestedAnswer;

  const db = loadQuestionsDb();
  if (!db.length) return null;

  const qId = String(q.id || q.questionId || '');
  const promptNorm = normalizePromptText(q.prompt || q.question || q.title || '');

  // Match by ID first
  const byId = db.find((item) => String(item.id || item.questionId) === qId);
  if (byId && (byId.suggestedAnswer || byId.answer)) {
    return byId.suggestedAnswer || byId.answer;
  }

  // Match by normalized prompt
  if (promptNorm) {
    const byPrompt = db.find((item) => {
      const p = normalizePromptText(item.prompt || item.question || item.title || '');
      return p && (p === promptNorm || (p.length > 20 && promptNorm.includes(p.slice(0, 30))));
    });
    if (byPrompt && (byPrompt.suggestedAnswer || byPrompt.answer)) {
      return byPrompt.suggestedAnswer || byPrompt.answer;
    }
  }

  return null;
}

function normalizeQuestion(q, index = 0) {
  if (!q) return null;
  const prompt = q.prompt || q.question || q.text || q.title || `Question ${index + 1}`;
  let options = [];
  if (Array.isArray(q.options)) {
    options = q.options.map((opt, i) => {
      if (typeof opt === 'string') return { id: String.fromCharCode(97 + i), label: opt };
      return {
        id: opt.id || opt.key || String.fromCharCode(97 + i),
        label: opt.label || opt.text || opt.title || String(opt),
      };
    });
  }

  let left = Array.isArray(q.left)
    ? q.left.map((o, i) => ({ id: o.id || `L${i + 1}`, label: o.label || o.text || String(o) }))
    : [];
  let right = Array.isArray(q.right)
    ? q.right.map((o, i) => ({ id: o.id || `R${i + 1}`, label: o.label || o.text || String(o) }))
    : [];
  let bank = Array.isArray(q.bank)
    ? q.bank.map((o, i) => ({ id: o.id || `W${i + 1}`, label: o.label || o.text || String(o) }))
    : options;
  let items = Array.isArray(q.items)
    ? q.items.map((o, i) => ({ id: o.id || `I${i + 1}`, label: o.label || o.text || String(o) }))
    : options;

  let blanks = Array.isArray(q.blanks) ? q.blanks : [];
  if (blanks.length === 0 && q.type === 'drag_into_blanks') {
    const found = (prompt.match(/\{\{([A-Z0-9_]+)\}\}/g) || []).map((m) => m.replace(/[\{\}]/g, ''));
    blanks = found.length > 0 ? found : ['B1', 'B2', 'B3'].slice(0, Math.min(3, Math.max(1, bank.length)));
  }

  let suggestedAnswer = findAnswerForQuestion(q);
  if (!suggestedAnswer) {
    if (q.type === 'single_choice' || q.type === 'true_false' || q.type === 'image_choice' || !q.type) {
      suggestedAnswer = options.length > 0 ? [options[0].id] : ['a'];
    } else if (q.type === 'match_following') {
      const map = {};
      left.forEach((l, i) => {
        if (right[i]) map[l.id] = right[i].id;
      });
      suggestedAnswer = map;
    } else if (q.type === 'drag_into_blanks') {
      const map = {};
      blanks.forEach((b, i) => {
        if (bank[i]) map[b] = bank[i].id;
      });
      suggestedAnswer = map;
    } else if (q.type === 'drag_drop') {
      suggestedAnswer = items.map((it) => it.id);
    }
  }

  return {
    ...q,
    id: q.id || q.questionId || String(index + 1),
    type: q.type || 'single_choice',
    prompt,
    options,
    left,
    right,
    bank,
    items,
    blanks,
    suggestedAnswer,
  };
}

function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const cleanB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(cleanB64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function normalizeG3QMobile(mobile) {
  const digits = String(mobile || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

function buildG3QDeviceInfo(fingerprint = null) {
  const fp = fingerprint || crypto.randomBytes(16).toString('hex');
  return {
    platform: 'web_desktop',
    os: 'Windows',
    osVersion: '10.0',
    browser: 'Chrome 130.0.0.0',
    fingerprint: fp,
  };
}

async function apiRequest(
  endpoint,
  { method = 'GET', body = null, token = null, headers: extraHeaders = null, baseUrl = API_BASE_URL, timeoutMs = 8000 } = {}
) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ...(extraHeaders || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.message || data?.error || `HTTP error ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function requestOtpLogin(mobile, fingerprint = null) {
  const cleanMobile = normalizeG3QMobile(mobile);
  if (!/^\d{10}$/.test(cleanMobile)) {
    throw new Error('Please enter a valid 10-digit mobile number.');
  }
  const device = buildG3QDeviceInfo(fingerprint);
  const res = await apiRequest('/auth/otp/request', {
    method: 'POST',
    headers: OTP_ORIGIN_HEADERS,
    body: { mobile: cleanMobile, device },
    timeoutMs: 10000,
  });
  return { ...res, mobile: cleanMobile, device };
}

async function verifyOtpLogin({ otpToken, otp, device = null, fingerprint = null }) {
  if (!otpToken) throw new Error('OTP session expired or missing. Please request a new OTP.');
  const cleanOtp = String(otp || '').trim();
  if (!/^\d{4,6}$/.test(cleanOtp)) {
    throw new Error('Please enter a valid 4-6 digit OTP code.');
  }
  const resolvedDevice = device && device.fingerprint ? device : buildG3QDeviceInfo(fingerprint);
  const res = await apiRequest('/auth/otp/verify', {
    method: 'POST',
    headers: OTP_ORIGIN_HEADERS,
    body: {
      otp_token: String(otpToken),
      otp: cleanOtp,
      device: resolvedDevice,
    },
    timeoutMs: 10000,
  });
  return { ...res, device: resolvedDevice };
}

async function enrollAuthDevice(token, device = null) {
  if (!token) return null;
  const baseDevice = device && device.fingerprint ? device : buildG3QDeviceInfo();
  try {
    return await apiRequest('/auth/device/enroll', {
      method: 'POST',
      token,
      headers: OTP_ORIGIN_HEADERS,
      body: {
        device: {
          platform: baseDevice.platform || 'web_desktop',
          deviceName: null,
          os: baseDevice.os || 'Windows',
          osVersion: baseDevice.osVersion || '10.0',
          browser: baseDevice.browser || 'Chrome 130.0.0.0',
          appVersion: null,
          fingerprint: baseDevice.fingerprint,
        },
      },
      timeoutMs: 5000,
    });
  } catch {
    return null;
  }
}

async function validateToken(token) {
  if (!token) return { valid: false, reason: 'No token provided' };
  try {
    const data = await apiRequest('/users/me', { method: 'GET', token, timeoutMs: 5000 });
    return { valid: true, user: data?.user || data };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

async function getUserPlayStatus(token) {
  try {
    const [meRes, sessionsRes] = await Promise.all([
      apiRequest('/users/me', { method: 'GET', token, timeoutMs: 5000 }).catch(() => null),
      apiRequest('/sessions', { method: 'GET', token, timeoutMs: 5000 }).catch(() => null),
    ]);
    const user = meRes?.user || meRes || null;
    const sessions = Array.isArray(sessionsRes)
      ? sessionsRes
      : Array.isArray(sessionsRes?.sessions)
        ? sessionsRes.sessions
        : Array.isArray(sessionsRes?.data)
          ? sessionsRes.data
          : [];

    const submitted = sessions.find(
      (s) => s.status === 'submitted' || s.status === 'completed' || s.completedAt
    );

    return {
      user,
      alreadyPlayed: Boolean(submitted),
      submittedSession: submitted || null,
      sessions,
      currentWeek: submitted?.week || CURRENT_ACTIVE_WEEK,
    };
  } catch (err) {
    return { user: null, alreadyPlayed: false, sessions: [], error: err.message };
  }
}

async function startSession(token, { language = 'en' } = {}) {
  return await apiRequest('/sessions', {
    method: 'POST',
    token,
    body: { language },
    timeoutMs: 8000,
  });
}

async function openSession(token, sessionId) {
  return await apiRequest(`/sessions/${sessionId}/open`, {
    method: 'POST',
    token,
    timeoutMs: 8000,
  });
}

async function getSession(token, sessionId) {
  const data = await apiRequest(`/sessions/${sessionId}`, {
    method: 'GET',
    token,
    timeoutMs: 8000,
  });
  if (data && Array.isArray(data.questions)) {
    data.questions = data.questions.map((q, idx) => normalizeQuestion(q, idx)).filter(Boolean);
  }
  return data;
}

async function saveQuestionProgress(token, sessionId, questionId, selectedAnswer, timeSpentMs) {
  try {
    return await apiRequest(`/sessions/${sessionId}/questions/${encodeURIComponent(questionId)}/progress`, {
      method: 'POST',
      token,
      baseUrl: QUIZ_BASE_URL,
      timeoutMs: 3000,
      body: { selectedAnswer, timeSpentMs: Math.round(timeSpentMs) },
    });
  } catch {
    try {
      return await apiRequest(`/sessions/${sessionId}/questions/${encodeURIComponent(questionId)}/progress`, {
        method: 'POST',
        token,
        baseUrl: API_BASE_URL,
        timeoutMs: 2500,
        body: { selectedAnswer, timeSpentMs: Math.round(timeSpentMs) },
      });
    } catch (e2) {
      return { success: true, saved: false, warning: e2.message };
    }
  }
}

async function submitSession(token, sessionId, { answers, timings, startedAt, abandoned = false }) {
  return await apiRequest(`/sessions/${sessionId}/submit`, {
    method: 'POST',
    token,
    baseUrl: API_BASE_URL,
    timeoutMs: 10000,
    body: { answers, timings, startedAt, abandoned },
  });
}

async function getSessionResult(token, sessionId) {
  return await apiRequest(`/sessions/${sessionId}/result`, {
    method: 'GET',
    token,
    timeoutMs: 8000,
  });
}

module.exports = {
  requestOtpLogin,
  verifyOtpLogin,
  enrollAuthDevice,
  validateToken,
  getUserPlayStatus,
  startSession,
  openSession,
  getSession,
  saveQuestionProgress,
  submitSession,
  getSessionResult,
  decodeJwtPayload,
  normalizeG3QMobile,
};
