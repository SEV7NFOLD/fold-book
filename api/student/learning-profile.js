"use strict";

const { readSession, isSameOriginRequest, sendJson } = require("./auth.js");

const COURSE_CODE = /^[A-Z]{2,5}\s?\d{3,4}$/i;
const ALLOWED_TYPES = new Set(["lesson", "chat", "live", "article", "video", "test"]);

function config() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? { url: url.replace(/\/$/, ""), key } : null;
}

async function readBody(request) {
  if (request.body !== undefined) {
    const text = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
    if (Buffer.byteLength(text) > 500000) throw new RangeError("Request is too large.");
    return typeof request.body === "string" ? JSON.parse(request.body) : request.body;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 500000) throw new RangeError("Request is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function databaseRequest(database, query, options = {}) {
  const response = await fetch(`${database.url}/rest/v1/student_learning_profiles${query}`, {
    method: options.method || "GET",
    headers: {
      apikey: database.key,
      Authorization: `Bearer ${database.key}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.body ? { Prefer: "resolution=merge-duplicates,return=minimal" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* Provider errors can be plain text. */ }
  if (!response.ok) {
    const error = new Error(data?.message || "The learner profile could not be saved.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

// A nickname for the Ranks tab: 2 to 20 letters, numbers, spaces, dots, dashes or underscores.
function cleanLeaderboardName(value) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return /^[\p{L}\p{N} ._-]{2,20}$/u.test(name) ? name : "";
}

// "ANNIE bassey ETIM" -> "Annie E.": first name plus the last name's initial, so classmates
// recognise each other without full names on a shared board.
function rankName(fullName) {
  // "Etim, Annie Bassey" is surname first: put the part after the comma first.
  const [before, after] = String(fullName || "").split(/,(.*)/s);
  const ordered = after && after.trim() ? `${after} ${before}` : String(fullName || "");
  const parts = ordered.split(/\s+/).filter((part) => /\p{L}/u.test(part));
  if (!parts.length) return "Learner";
  const title = (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  const first = title(parts[0]);
  return parts.length > 1 ? `${first} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : first;
}

async function restRequest(database, table, query, options = {}) {
  const response = await fetch(`${database.url}/rest/v1/${table}${query}`, {
    method: options.method || "GET",
    headers: {
      apikey: database.key,
      Authorization: `Bearer ${database.key}`,
      ...(options.body ? { "Content-Type": "application/json", Prefer: "return=minimal" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* plain-text provider error */ }
  if (!response.ok) {
    const error = new Error(data?.message || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

// All-time XP ranks from the XP each signed-in student has synced to their account.
async function leaderboard(database, registration, scope) {
  const [profiles, accounts] = await Promise.all([
    restRequest(database, "student_learning_profiles",
      "?select=reg_number,xp:study_state->accountStats->>xp,nickname:study_state->>leaderboardName&limit=10000"),
    restRequest(database, "student_accounts", "?select=reg_number,full_name,academic_level&limit=10000"),
  ]);
  const accountByReg = new Map((accounts || []).map((account) => [account.reg_number, account]));
  const ownLevel = accountByReg.get(registration)?.academic_level || "";
  const rows = (profiles || [])
    .map((profile) => {
      const account = accountByReg.get(profile.reg_number);
      return account && {
        reg: profile.reg_number,
        xp: Math.max(0, Math.floor(Number(profile.xp) || 0)),
        level: account.academic_level,
        name: cleanLeaderboardName(profile.nickname) || rankName(account.full_name),
      };
    })
    .filter((row) => row && row.xp > 0 && (scope !== "level" || row.level === ownLevel))
    .sort((left, right) => right.xp - left.xp || left.name.localeCompare(right.name));
  const entries = rows.map((row, index) => ({
    rank: index + 1, name: row.name, xp: row.xp, level: row.level, isCurrentUser: row.reg === registration,
  }));
  const own = entries.find((entry) => entry.isCurrentUser) || null;
  const top = entries.slice(0, 10);
  if (own && own.rank > 10) top.push(own);
  return { scope: scope === "level" ? "level" : "all", level: ownLevel, total: entries.length, entries: top, you: own };
}

function cleanModuleAttempts(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).slice(0, 12).flatMap(([id, record]) => {
    if (!/^[a-z0-9-]{2,100}$/i.test(id) || !record || typeof record !== "object") return [];
    return [[id, {
      attempts: Math.max(0, Math.min(1000, Math.floor(Number(record.attempts) || 0))),
      correct: Math.max(0, Math.min(1000, Math.floor(Number(record.correct) || 0))),
      wrong: Math.max(0, Math.min(1000, Math.floor(Number(record.wrong) || 0))),
      questionResults: Array.isArray(record.questionResults) ? record.questionResults.slice(0, 15).map((answer) => answer === true) : [],
      questionWrongAttempts: Array.isArray(record.questionWrongAttempts)
        ? record.questionWrongAttempts.slice(0, 15).map((attempts) => Math.max(0, Math.min(1000, Math.floor(Number(attempts) || 0))))
        : [],
      questionFirstPassDone: Array.isArray(record.questionFirstPassDone) ? record.questionFirstPassDone.slice(0, 15).map((done) => done === true) : [],
      correctionMode: record.correctionMode === true,
      activityComplete: record.activityComplete === true,
      rewardClaimed: record.rewardClaimed === true,
    }]];
  }));
}

function cleanChatSessions(value) {
  if (!Array.isArray(value)) return [];
  const sessions = [];
  let totalBytes = 0;
  for (const raw of value.slice(0, 20)) {
    if (!raw || typeof raw !== "object" || !/^[a-z0-9_-]{8,80}$/i.test(String(raw.id || "")) || !Array.isArray(raw.messages)) continue;
    const messages = raw.messages.slice(-30).map((message) => ({
      role: message?.role === "user" ? "user" : message?.role === "assistant" ? "assistant" : "",
      text: typeof message?.text === "string" ? message.text.trim().slice(0, 3000) : "",
    })).filter((message) => message.role && message.text);
    if (!messages.length) continue;
    const courseCode = cleanText(raw.courseCode, 12).toUpperCase();
    const candidate = {
      id: String(raw.id),
      title: cleanText(raw.title, 80) || "New conversation",
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
      courseCode: COURSE_CODE.test(courseCode) ? courseCode : "",
      topicCourse: cleanText(raw.topicCourse, 80),
      messages,
    };
    while (candidate.messages.length > 2 && Buffer.byteLength(JSON.stringify(candidate)) + totalBytes > 280000) {
      candidate.messages.shift();
    }
    const size = Buffer.byteLength(JSON.stringify(candidate));
    if (size + totalBytes > 280000) break;
    sessions.push(candidate);
    totalBytes += size;
  }
  return sessions;
}

function cleanStudentState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const studyPaths = {};
  const completedByCourse = {};
  const attemptsByCourse = {};
  const sources = {};
  const titles = {};
  const deletedPaths = Array.isArray(value.deletedPaths) ? [...new Set(value.deletedPaths.map((code) => cleanText(code, 12).toUpperCase()).filter((code) => COURSE_CODE.test(code)))].slice(0, 30) : [];
  const sourcePaths = value.studyPaths && typeof value.studyPaths === "object" && !Array.isArray(value.studyPaths)
    ? Object.entries(value.studyPaths).slice(0, 30) : [];
  for (const [rawCode, modules] of sourcePaths) {
    const code = cleanText(rawCode, 12).toUpperCase();
    if (!COURSE_CODE.test(code)) continue;
    const path = cleanPath(modules, code);
    if (!path.length) continue;
    studyPaths[code] = path;
    const completed = value.courseCompleted?.[rawCode] ?? value.courseCompleted?.[code];
    completedByCourse[code] = Array.isArray(completed)
      ? completed.filter((id) => typeof id === "string" && path.some((module) => module.id === id)).slice(0, 12) : [];
    const attempts = value.moduleAttempts?.[rawCode] ?? value.moduleAttempts?.[code];
    attemptsByCourse[code] = cleanModuleAttempts(attempts);
    const source = value.studyPathSources?.[rawCode] ?? value.studyPathSources?.[code];
    const title = value.studyPathTitles?.[rawCode] ?? value.studyPathTitles?.[code];
    if (typeof source === "string") sources[code] = cleanText(source, 500);
    if (typeof title === "string") titles[code] = cleanText(title, 120);
  }
  const activeCourse = cleanText(value.activeCourse, 12).toUpperCase();
  const learnerProfile = value.learnerProfile && typeof value.learnerProfile === "object" && !Array.isArray(value.learnerProfile)
    ? value.learnerProfile : {};
  const accountStats = value.accountStats && typeof value.accountStats === "object" && !Array.isArray(value.accountStats)
    ? value.accountStats : {};
  return {
    version: 1,
    activeCourse: COURSE_CODE.test(activeCourse) ? activeCourse : Object.keys(studyPaths)[0] || "",
    studyPaths,
    courseCompleted: completedByCourse,
    moduleAttempts: attemptsByCourse,
    studyPathSources: sources,
    studyPathTitles: titles,
    deletedPaths,
    learnerProfile: {
      goal: cleanText(learnerProfile.goal, 100),
      difficulties: cleanText(learnerProfile.difficulties, 600),
      note: cleanText(learnerProfile.note, 600),
      pace: ["gentle", "balanced", "quick"].includes(learnerProfile.pace) ? learnerProfile.pace : "balanced",
    },
    leaderboardName: cleanLeaderboardName(value.leaderboardName),
    onboardingComplete: value.onboardingComplete === true || Object.keys(studyPaths).length > 0,
    migrationComplete: value.migrationComplete === true,
    accountStatsReady: value.accountStatsReady === true || Boolean(value.accountStats && typeof value.accountStats === "object"),
    accountStats: {
      xp: Math.max(0, Math.min(100000000, Math.floor(Number(accountStats.xp) || 0))),
      gems: Math.max(0, Math.min(100000000, Math.floor(Number(accountStats.gems) || 0))),
      streak: Math.max(0, Math.min(100000, Math.floor(Number(accountStats.streak) || 0))),
      fuel: Math.max(0, Math.min(100, Math.floor(Number.isFinite(Number(accountStats.fuel)) ? Number(accountStats.fuel) : 100))),
      referralCount: Math.max(0, Math.min(1000000, Math.floor(Number(accountStats.referralCount) || 0))),
      referralRewardClaimed: accountStats.referralRewardClaimed === true,
      demoPassExpiresAt: Math.max(0, Math.floor(Number(accountStats.demoPassExpiresAt) || 0)),
      examRewardClaimed: accountStats.examRewardClaimed === true,
      lastStudyDate: /^\d{4}-\d{2}-\d{2}$/.test(accountStats.lastStudyDate || "") ? accountStats.lastStudyDate : "",
      activityDays: Array.isArray(accountStats.activityDays)
        ? accountStats.activityDays.filter((day) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)).slice(-35) : [],
    },
    chatSessions: cleanChatSessions(value.chatSessions),
  };
}

function mergeStudentState(existing, mode, courseCode, completed, attempts, path, payload) {
  const current = cleanStudentState(existing) || {
    version: 1, activeCourse: "", studyPaths: {}, courseCompleted: {}, moduleAttempts: {},
    studyPathSources: {}, studyPathTitles: {}, deletedPaths: [],
    learnerProfile: { goal: "", difficulties: "", note: "", pace: "balanced" }, onboardingComplete: false, migrationComplete: false,
    accountStatsReady: false,
    accountStats: { xp: 0, gems: 0, streak: 0, fuel: 100, referralCount: 0, referralRewardClaimed: false, demoPassExpiresAt: 0, examRewardClaimed: false, lastStudyDate: "", activityDays: [] },
    chatSessions: [],
  };
  if (mode === "finish_import") return { ...current, activeCourse: courseCode, migrationComplete: true };
  const next = { ...current, activeCourse: courseCode };
  if (payload.accountStats && typeof payload.accountStats === "object" && !Array.isArray(payload.accountStats)) {
    next.accountStats = cleanStudentState({ accountStats: payload.accountStats }).accountStats;
    next.accountStatsReady = true;
  }
  if (mode === "account_stats") return next;
  if (path.length) next.studyPaths = { ...current.studyPaths, [courseCode]: path };
  next.courseCompleted = { ...current.courseCompleted, [courseCode]: completed };
  next.moduleAttempts = { ...current.moduleAttempts, [courseCode]: attempts };
  const deleted = new Set(current.deletedPaths || []);
  for (const code of Array.isArray(payload.deletedPaths) ? payload.deletedPaths : []) {
    const normalized = cleanText(code, 12).toUpperCase();
    if (COURSE_CODE.test(normalized)) deleted.add(normalized);
  }
  if (path.length) deleted.delete(courseCode);
  next.deletedPaths = [...deleted].slice(-30);
  for (const code of next.deletedPaths) {
    delete next.studyPaths[code];
    delete next.courseCompleted[code];
    delete next.moduleAttempts[code];
    delete next.studyPathSources[code];
    delete next.studyPathTitles[code];
  }
  if (mode === "path" || mode === "import_path") {
    next.studyPathSources = { ...current.studyPathSources, [courseCode]: cleanText(payload.pathSource, 500) };
    next.studyPathTitles = { ...current.studyPathTitles, [courseCode]: cleanText(payload.courseTitle, 120) };
    const learnerProfile = payload.learnerProfile && typeof payload.learnerProfile === "object" ? payload.learnerProfile : {};
    next.learnerProfile = {
      goal: cleanText(learnerProfile.goal, 100),
      difficulties: cleanText(learnerProfile.difficulties, 600),
      note: cleanText(learnerProfile.note, 600),
      pace: ["gentle", "balanced", "quick"].includes(learnerProfile.pace) ? learnerProfile.pace : "balanced",
    };
  }
  next.onboardingComplete = next.onboardingComplete || path.length > 0;
  if (mode === "path") next.migrationComplete = true;
  return next;
}

function cleanPath(path, courseCode) {
  if (!Array.isArray(path)) return [];
  return path.filter((item) => item && typeof item === "object" && !Array.isArray(item)
    && typeof item.id === "string" && /^[a-z0-9-]{2,100}$/i.test(item.id)
    && typeof item.title === "string" && item.title.trim().length > 0 && item.title.length <= 120
    && ALLOWED_TYPES.has(item.activityType))
    .map((item) => ({
      id: item.id,
      title: item.title.trim(),
      lesson: cleanText(item.lesson, 1800),
      question: cleanText(item.question, 500),
      answers: Array.isArray(item.answers) ? item.answers.slice(0, 4).map((answer) => cleanText(answer, 250)) : [],
      correctAnswer: Number.isInteger(item.correctAnswer) && item.correctAnswer >= 0 && item.correctAnswer <= 3 ? item.correctAnswer : 0,
      questions: Array.isArray(item.questions) ? item.questions.slice(0, 15).filter((question) => question && typeof question === "object")
        .map((question) => ({
          question: cleanText(question.question, 500),
          answers: Array.isArray(question.answers) ? question.answers.slice(0, 4).map((answer) => cleanText(answer, 250)) : [],
          correctAnswer: Number.isInteger(question.correctAnswer) && question.correctAnswer >= 0 && question.correctAnswer <= 3 ? question.correctAnswer : 0,
          explanation: cleanText(question.explanation, 600),
        })).filter((question) => question.question && question.answers.length >= 2 && question.answers.every(Boolean) && question.correctAnswer < question.answers.length) : [],
      activityType: item.activityType,
      activityText: cleanText(item.activityText, 1200),
      chatPrompt: cleanText(item.chatPrompt, 500),
      youtubeSearch: cleanText(item.youtubeSearch, 200),
      courseCode,
    }));
}

module.exports = async function learningProfileHandler(request, response) {
  if (!isSameOriginRequest(request)) return sendJson(response, 403, { error: "A same-origin request is required." });
  const session = readSession(request);
  if (!session) return sendJson(response, 401, { error: "Please sign in again." });
  const database = config();
  if (!database) return sendJson(response, 503, { error: "The learning profile service is not configured." });
  const regNumber = encodeURIComponent(session.registration);

  if (request.method === "GET") {
    try {
      const data = await databaseRequest(database, `?select=*&reg_number=eq.${regNumber}&limit=1`);
      return sendJson(response, 200, { profile: data?.[0] || null });
    } catch (error) {
      console.error("Student learning profile read failed:", error.message);
      return sendJson(response, 503, { error: "Could not load your saved learning profile." });
    }
  }
  if (request.method !== "POST") {
    response.setHeader("Allow", "GET, POST");
    return sendJson(response, 405, { error: "Method not allowed." });
  }

  let payload;
  try { payload = await readBody(request); }
  catch (error) { return sendJson(response, error instanceof RangeError ? 413 : 400, { error: "Enter a valid learning profile." }); }
  if (payload?.action === "chat-history") {
    const operation = payload.operation;
    if (!["load", "save"].includes(operation)) return sendJson(response, 400, { error: "Choose a valid chat history action." });
    try {
      const existingRows = await databaseRequest(database, `?select=study_state&reg_number=eq.${regNumber}&limit=1`);
      const existingState = existingRows?.[0]?.study_state && typeof existingRows[0].study_state === "object"
        ? existingRows[0].study_state : {};
      if (operation === "load") return sendJson(response, 200, { sessions: cleanChatSessions(existingState.chatSessions) });
      const sessions = cleanChatSessions(payload.sessions);
      const studyState = { ...existingState, chatSessions: sessions };
      await databaseRequest(database, "?on_conflict=reg_number", {
        method: "POST",
        body: { reg_number: session.registration, study_state: studyState, updated_at: new Date().toISOString() },
      });
      return sendJson(response, 200, { ok: true, sessions });
    } catch (error) {
      console.error("Student Dr. Eco chat history operation failed:", error.message);
      return sendJson(response, 503, { error: "Could not sync your chat history. Check your connection and try again." });
    }
  }
  if (payload?.action === "leaderboard") {
    try {
      return sendJson(response, 200, await leaderboard(database, session.registration, payload.scope));
    } catch (error) {
      console.error("Leaderboard read failed:", error.message);
      return sendJson(response, 503, { error: "Rankings are taking a short break. Your XP is safe, so check back soon." });
    }
  }
  if (payload?.action === "leaderboard-name") {
    const raw = typeof payload.name === "string" ? payload.name.trim() : "";
    const nickname = cleanLeaderboardName(raw);
    if (raw && !nickname) return sendJson(response, 400, { error: "Use 2 to 20 letters, numbers or spaces." });
    try {
      const existing = (await databaseRequest(database, `?select=study_state&reg_number=eq.${regNumber}&limit=1`))?.[0];
      if (!existing) return sendJson(response, 409, { error: "Finish one lesson first, then set your name on Ranks." });
      const state = existing.study_state && typeof existing.study_state === "object" ? existing.study_state : {};
      await restRequest(database, "student_learning_profiles", `?reg_number=eq.${regNumber}`, {
        method: "PATCH",
        body: { study_state: { ...state, leaderboardName: nickname }, updated_at: new Date().toISOString() },
      });
      return sendJson(response, 200, { ok: true, name: nickname });
    } catch (error) {
      console.error("Leaderboard name save failed:", error.message);
      return sendJson(response, 503, { error: "Couldn’t save your name just now. Try again." });
    }
  }
  if (["list", "join", "state", "answer"].includes(payload?.action)) {
    request.body = payload;
    return require("../../lib/api-handlers/student/quiz.js")(request, response);
  }

  const courseCode = cleanText(payload?.courseCode, 12).toUpperCase();
  if (!COURSE_CODE.test(courseCode)) return sendJson(response, 400, { error: "Enter a valid course code." });
  const completed = Array.isArray(payload.completedModuleIds)
    ? payload.completedModuleIds.filter((id) => typeof id === "string" && id.length <= 100).slice(0, 12)
    : [];
  const mode = payload.mode;
  if (!["path", "progress", "import_path", "finish_import", "account_stats", "delete_path"].includes(mode)) return sendJson(response, 400, { error: "Choose a valid profile update." });
  if (mode === "delete_path") {
    try {
      await databaseRequest(database, `?reg_number=eq.${regNumber}&course_code=eq.${encodeURIComponent(courseCode)}`, { method: "DELETE" });
      return sendJson(response, 200, { ok: true });
    } catch (error) {
      console.error("Student path deletion failed:", error.message);
      return sendJson(response, 503, { error: "Could not remove the saved path from your account yet." });
    }
  }
  const path = cleanPath(payload.studyPath, courseCode);
  if (["path", "import_path"].includes(mode) && !path.length) return sendJson(response, 400, { error: "A valid personalized path is required." });
  const attempts = cleanModuleAttempts(payload.moduleAttempts);
  const row = {
    reg_number: session.registration,
    learner_goal: "",
    difficulty_topics: "",
    learner_note: "",
    pace: "balanced",
    course_code: courseCode,
    course_title: cleanText(payload.courseTitle, 120),
    study_path: path,
    completed_module_ids: completed,
    path_source: "",
    module_attempts: attempts,
    updated_at: new Date().toISOString(),
  };
  if (mode === "path" || mode === "import_path") {
    const learnerProfile = payload.learnerProfile && typeof payload.learnerProfile === "object" ? payload.learnerProfile : {};
    row.learner_goal = cleanText(learnerProfile.goal, 100);
    row.difficulty_topics = cleanText(learnerProfile.difficulties, 600);
    row.learner_note = cleanText(learnerProfile.note, 600);
    row.pace = ["gentle", "balanced", "quick"].includes(learnerProfile.pace) ? learnerProfile.pace : "balanced";
    row.study_path = path;
    row.path_source = cleanText(payload.pathSource, 500);
  } else if (mode === "progress") {
    if (typeof payload.pathSource === "string") row.path_source = cleanText(payload.pathSource, 500);
  }

  try {
    const existingRows = await databaseRequest(database, `?select=*&reg_number=eq.${regNumber}&limit=1`);
    const existingProfile = existingRows?.[0];
    if (existingProfile) {
      const unchangedColumns = ["learner_goal", "difficulty_topics", "learner_note", "pace"];
      for (const column of unchangedColumns) {
        if (mode !== "path" && mode !== "import_path") row[column] = existingProfile[column] ?? row[column];
      }
      if (mode === "account_stats" || (!path.length && mode === "progress")) {
        for (const column of ["course_code", "course_title", "study_path", "completed_module_ids", "path_source", "module_attempts"]) {
          row[column] = existingProfile[column] ?? row[column];
        }
      } else if (mode === "finish_import") {
        row.study_path = existingProfile.study_path ?? row.study_path;
        row.path_source = existingProfile.path_source ?? row.path_source;
      }
    }
    const currentState = existingProfile?.study_state;
    const nextState = mergeStudentState(currentState, mode, courseCode, completed, attempts, path, payload);
    row.study_state = nextState;
    row.module_attempts = attempts;
    await databaseRequest(database, "?on_conflict=reg_number", { method: "POST", body: row });
    return sendJson(response, 200, { ok: true });
  } catch (error) {
    console.error("Student learning profile write failed:", error.message);
    return sendJson(response, 503, {
      error: "Could not save the shared learning profile. Check that the learning-profile SQL setup has been applied.",
    });
  }
};

module.exports.rankName = rankName;
module.exports.cleanLeaderboardName = cleanLeaderboardName;
