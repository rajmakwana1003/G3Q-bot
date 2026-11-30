const g3q = require('./g3qClient');
const db = require('../db/queries');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Picks a randomized target duration (in ms) between admin's configured minMs and maxMs.
 * Ensures >= 50,010 ms if minMs >= 50,000 ms to safely clear G3Q's 50s anti-cheat threshold.
 */
function pickRandomTargetMs(minMs, maxMs) {
  const safeMin = minMs >= 50000 && maxMs >= 50010 ? Math.max(minMs, 50010) : minMs;
  const effectiveMin = Math.min(safeMin, maxMs);
  return Math.floor(Math.random() * (maxMs - effectiveMin + 1)) + effectiveMin;
}

/**
 * Generates natural per-question timings summing up to targetTotalMs.
 */
function buildSchedule(questionCount, targetTotalMs) {
  const spread = [2600, 3900, 2700, 4200, 2400, 4500, 3100, 4400, 2200, 4000, 3600, 4300, 2500, 3700, 3100];
  const raw = [];
  let sum = 0;
  for (let i = 0; i < questionCount; i++) {
    const base = spread[i % spread.length] || 3300;
    const jitter = (Math.random() - 0.5) * 350;
    const val = Math.max(1500, Math.round(base + jitter));
    raw.push(val);
    sum += val;
  }

  const schedule = [];
  let allocated = 0;
  for (let i = 0; i < questionCount; i++) {
    if (i === questionCount - 1) {
      schedule.push(Math.max(1000, targetTotalMs - allocated));
    } else {
      const ms = Math.round((raw[i] / sum) * targetTotalMs);
      schedule.push(ms);
      allocated += ms;
    }
  }
  return schedule;
}

/**
 * Runs a full G3Q quiz session for a Telegram user's active G3Q account,
 * paced to a randomized duration within the admin's configured time range.
 */
async function executeAutomatedQuiz({ botUser, account, language = 'en', onProgress = null }) {
  const range = await db.getSubmitTimeRange();
  const targetTimeMs = pickRandomTargetMs(range.minMs, range.maxMs);

  // 1. Check play status before starting
  const playStatus = await g3q.getUserPlayStatus(account.token);
  if (playStatus?.alreadyPlayed) {
    await db.markAccountPlayed(account.id, true);
    const prev = playStatus.submittedSession;
    const err = new Error(
      `Account "${account.name || account.mobile}" has already played this week` +
        (prev?.correctCount !== undefined ? ` (Score: ${prev.correctCount}/15)` : '.')
    );
    err.alreadyPlayed = true;
    err.playStatus = playStatus;
    throw err;
  }

  // 2. Start & open G3Q session
  const startRes = await g3q.startSession(account.token, { language });
  const sessionId = startRes.sessionId;
  if (!sessionId) {
    throw new Error('G3Q did not return a valid sessionId.');
  }

  await g3q.openSession(account.token, sessionId);
  const sessionDetails = await g3q.getSession(account.token, sessionId);
  const questions = sessionDetails.questions || [];
  if (!questions.length) {
    throw new Error('No questions returned for this quiz session.');
  }

  const startedAt = Number(sessionDetails.startedAt) || Date.now();
  const dbSession = await db.createQuizSession({
    sessionId,
    telegramUserId: botUser.id,
    g3qAccountId: account.id,
    week: sessionDetails.week || 4,
    quizTitle: sessionDetails.quizTitle || 'G3Q Quiz',
    questionCount: questions.length,
    targetTimeMs,
    configuredMinMs: range.minMs,
    configuredMaxMs: range.maxMs,
  });

  try {
    const schedule = buildSchedule(questions.length, targetTimeMs);
    const answers = {};
    const timings = {};

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const qTimeMs = schedule[i];
      const remainingToTarget = Math.max(0, targetTimeMs - (Date.now() - startedAt));
      const waitMs = i === questions.length - 1 ? remainingToTarget : Math.min(qTimeMs, remainingToTarget);

      if (waitMs > 0) {
        await sleep(waitMs);
      }

      const selected = q.suggestedAnswer;
      answers[q.id] = selected;
      timings[q.id] = qTimeMs;

      await g3q.saveQuestionProgress(account.token, sessionId, q.id, selected, qTimeMs);

      if (typeof onProgress === 'function') {
        await onProgress({
          index: i + 1,
          total: questions.length,
          elapsedMs: Date.now() - startedAt,
          targetTimeMs,
        }).catch(() => {});
      }
    }

    // Precision hold until exact randomized targetTimeMs
    const elapsedBeforeSubmit = Date.now() - startedAt;
    if (elapsedBeforeSubmit < targetTimeMs) {
      await sleep(targetTimeMs - elapsedBeforeSubmit);
    }

    let submitRes = await g3q.submitSession(account.token, sessionId, {
      answers,
      timings,
      startedAt,
      abandoned: false,
    });

    if (!submitRes?.certificateId || submitRes?.correctCount === undefined) {
      try {
        const resData = await g3q.getSessionResult(account.token, sessionId);
        if (resData) submitRes = { ...submitRes, ...resData };
      } catch {}
    }

    const actualTimeMs = submitRes?.totalTimeMs || Date.now() - startedAt;
    const correctCount = submitRes?.correctCount ?? questions.length;
    const wrongCount = submitRes?.wrongCount ?? Math.max(0, questions.length - correctCount);
    const percentage = submitRes?.percentage ?? Math.round((correctCount / questions.length) * 100);
    const certificateId = submitRes?.certificateId || null;

    const completed = await db.completeQuizSession(dbSession.id, {
      correctCount,
      wrongCount,
      percentage,
      actualTimeMs,
      certificateId,
      answers,
      timings,
    });

    await db.markAccountPlayed(account.id, true);

    return {
      session: completed,
      targetTimeMs,
      actualTimeMs,
      range,
      correctCount,
      questionCount: questions.length,
      percentage,
      certificateId,
    };
  } catch (err) {
    await db.failQuizSession(dbSession.id, err.message);
    throw err;
  }
}

module.exports = {
  pickRandomTargetMs,
  executeAutomatedQuiz,
};
