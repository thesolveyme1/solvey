import {
    YEAR5_MODULES,
    CATEGORY_LABELS,
    SYNC_CHANNEL_NAME,
    extractQuestions,
    getQuestionId,
    resolveMediaPath,
    hasArabic,
    getIDBCache
} from "./data-catalog.js";
import { saveFirebaseConfigOverride } from "./firebase-config.js";
import {
    loadLocalStore,
    createCloudBridge,
    formatDuration
} from "./store.js";

const OPTION_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const ACTIVE_SESSION_STORAGE_KEY = "solvey_active_session_v1";
const STATS_RANGE_STORAGE_KEY = "solvey_stats_range_v1";
const PENDING_AUTH_DEST_KEY = "solvey_pending_auth_dest_v1";

function getCurrentUid() {
    return cloud && cloud.bridge && cloud.bridge.user ? cloud.bridge.user.uid : null;
}

function isUserSignedIn() {
    return Boolean(cloud && cloud.bridge && cloud.bridge.ready && cloud.bridge.user);
}

function loadSavedStatsRange(uid = getCurrentUid()) {
    if (!uid) return "30d";
    try {
        const scopedKey = `${STATS_RANGE_STORAGE_KEY}_${uid}`;
        let v = localStorage.getItem(scopedKey);
        if (!v) {
            const legacy = localStorage.getItem(STATS_RANGE_STORAGE_KEY);
            if (legacy === "7d" || legacy === "30d" || legacy === "all") {
                localStorage.setItem(scopedKey, legacy);
                v = legacy;
            }
        }
        if (v === "7d" || v === "30d" || v === "all") return v;
    } catch (_) {}
    return "30d";
}

const SUBJECT_BANNERS = {
    "Anesthesia & Critical Care": "./banner/anesthesia.webp",
    "ENT": "./banner/ent.webp",
    "Family Medicine": "./banner/family-med.webp",
    "Obstetrics & Gynecology": "./banner/obgyn.webp",
    "Ophthalmology": "./banner/ophthalmology.webp",
    "Orthopedic Surgery": "./banner/ortho.webp",
    "Pediatrics": "./banner/peds.webp",
    "Toxicology & Emergency Medicine": "./banner/tox.webp"
};

const appState = {
    activeNav: "home",
    category: "all",
    search: "",
    currentUid: null,
    initialDraftChecked: false,
    initialDeepLink: null,
    pendingAuthDest: null,
    store: loadLocalStore(null),
    storeVersion: 0,
    statsRange: "30d",
    modulesCache: {},    // { modKey: rawTree }
    cloudChecked: {},    // { modKey: true }
    setup: null,         // { mod, lessons: [{ key, label }], selectedLessons: Set, search, settings }
    session: null,       // active quiz session
    results: null,       // current viewed session result
    resultsFilter: "all",
    mistakesSubject: null,
    mistakesCategory: "all",
    modulesPreloaded: false,
    timerInterval: null,
    autoFinishTimer: null
};

function recordQuestionAnswerInStore(qid, modKey, isCorrect, chosenIdx, chosenText) {
    if (!isUserSignedIn()) return;
    const s = appState.store;
    s.answered[qid] = isCorrect ? "correct" : "wrong";
    if (!s.wrongAnswers || typeof s.wrongAnswers !== "object") {
        s.wrongAnswers = {};
    }
    if (isCorrect) {
        delete s.wrongAnswers[qid];
    } else {
        s.wrongAnswers[qid] = {
            chosenIndex: chosenIdx,
            chosenText: chosenText || "",
            moduleKey: modKey,
            updatedAt: Date.now()
        };
        s.wrongCounts[qid] = (s.wrongCounts[qid] || 0) + 1;
    }
    s.attemptCounts[qid] = (s.attemptCounts[qid] || 0) + 1;
    appState.storeVersion++;
}

function savePendingAuthDest(dest) {
    appState.pendingAuthDest = dest || null;
    try {
        if (!dest) sessionStorage.removeItem(PENDING_AUTH_DEST_KEY);
        else sessionStorage.setItem(PENDING_AUTH_DEST_KEY, JSON.stringify(dest));
    } catch (_) {}
}

function consumePendingAuthDest() {
    let dest = appState.pendingAuthDest;
    appState.pendingAuthDest = null;
    try {
        if (!dest) {
            const raw = sessionStorage.getItem(PENDING_AUTH_DEST_KEY);
            if (raw) dest = JSON.parse(raw);
        }
        sessionStorage.removeItem(PENDING_AUTH_DEST_KEY);
    } catch (_) {}
    return dest || null;
}

function captureInitialDeepLink() {
    try {
        const params = new URLSearchParams(window.location.search || "");
        const modParam = params.get("module");
        if (modParam) {
            return { type: "setup", modKey: modParam };
        }
        const navParam = params.get("nav");
        if (navParam && ["home", "mistakes", "favorites", "history", "stats"].includes(navParam)) {
            return { type: "nav", navKey: navParam };
        }
        const rawHash = (window.location.hash || "").replace(/^#/, "");
        if (!rawHash || rawHash === "login") return null;
        if (rawHash.startsWith("setup=")) {
            return { type: "setup", modKey: decodeURIComponent(rawHash.slice(6)) };
        }
        if (["home", "mistakes", "favorites", "history", "stats"].includes(rawHash)) {
            return { type: "nav", navKey: rawHash };
        }
    } catch (_) {}
    return null;
}

function openLoginView(errorMsg = "") {
    stopSessionTimer();
    document.documentElement.setAttribute("data-auth", "out");
    const loginView = document.getElementById("view-login");
    if (loginView) {
        loginView.setAttribute("aria-hidden", "false");
        loginView.classList.add("is-active");
    }
    const errEl = document.getElementById("login-error-msg");
    if (errEl) {
        if (errorMsg) {
            errEl.textContent = errorMsg;
            errEl.style.display = "block";
        } else {
            errEl.textContent = "";
            errEl.style.display = "none";
        }
    }
    window.scrollTo({ top: 0, behavior: "auto" });
}

function requireAuthFor(dest) {
    if (isUserSignedIn()) return true;
    savePendingAuthDest(dest || { type: "home" });
    openLoginView();
    return false;
}

async function runPendingAuthDest(dest) {
    if (!dest || !isUserSignedIn()) return false;
    if (dest.type === "setup" && dest.modKey) {
        const mod = YEAR5_MODULES.find((m) => m.key === dest.modKey);
        if (mod) {
            await openSessionSetup(mod, dest.presetOverride || null);
            return true;
        }
    } else if (dest.type === "weak_lessons") {
        if (dest.modKey && dest.lessonId) {
            const mod = YEAR5_MODULES.find((m) => m.key === dest.modKey);
            if (mod) {
                await cloud.loadModuleTree(mod, appState.modulesCache, appState.cloudChecked);
                const lesson = getModuleLessonStats(mod).find((l) => l.lessonId === dest.lessonId);
                if (lesson) {
                    startWeakLessonsSession(lesson);
                    return true;
                }
            }
        }
        startWeakLessonsSession();
        return true;
    } else if (dest.type === "resume_pending" && dest.pendingId) {
        resumePendingSession(dest.pendingId);
        return true;
    } else if (dest.type === "resume_draft") {
        const draft = loadActiveSessionDraft();
        if (draft) {
            appState.session = draft;
            openQuestionScreen();
            return true;
        }
    } else if (dest.type === "mistakes_practice" && dest.subjectId) {
        appState.mistakesSubject = dest.subjectId;
        appState.mistakesCategory = dest.category || "all";
        appState.activeNav = "mistakes";
        document.querySelectorAll("#main-nav .text-link").forEach((btn) => {
            btn.classList.toggle("is-active", btn.dataset.nav === "mistakes");
        });
        setView("view-mistakes");
        renderMistakes();
        return true;
    } else if (dest.type === "nav" && dest.navKey) {
        navigateTo(dest.navKey);
        return true;
    }
    navigateTo("home");
    return true;
}

function handleAuthStateChanged(user) {
    const nextUid = user ? user.uid : null;
    const prevUid = appState.currentUid;
    appState.currentUid = nextUid;

    if (nextUid) {
        document.documentElement.setAttribute("data-auth", "in");
        const loginView = document.getElementById("view-login");
        if (loginView) {
            loginView.setAttribute("aria-hidden", "true");
            loginView.classList.remove("is-active");
        }

        if (prevUid !== nextUid) {
            appState.store = loadLocalStore(nextUid);
            appState.statsRange = loadSavedStatsRange(nextUid);
            appState.storeVersion++;
        }
        updateAuthUI();
        if (!appState.modulesPreloaded) preloadAllModules();

        const dest = consumePendingAuthDest() || (!appState.initialDraftChecked ? appState.initialDeepLink : null);
        appState.initialDeepLink = null;
        if (dest) {
            appState.initialDraftChecked = true;
            runPendingAuthDest(dest);
            return;
        }

        if (!appState.initialDraftChecked) {
            appState.initialDraftChecked = true;
            const restoredDraft = loadActiveSessionDraft(nextUid);
            if (restoredDraft) {
                appState.session = restoredDraft;
                openQuestionScreen();
                return;
            }
        }

        navigateTo(appState.activeNav || "home");
        return;
    }

    // Signed out
    if (!cloud.bridge.ready && cloud.bridge.authResolved) {
        document.documentElement.setAttribute("data-auth", "in");
        updateAuthUI();
        if (!appState.modulesPreloaded) preloadAllModules();
        navigateTo("home");
        return;
    }

    appState.initialDraftChecked = true;
    appState.store = loadLocalStore(null);
    appState.statsRange = "30d";
    appState.session = null;
    appState.setup = null;
    appState.results = null;
    appState.storeVersion++;
    stopSessionTimer();

    if (!appState.pendingAuthDest && appState.initialDeepLink) {
        try {
            if (!sessionStorage.getItem(PENDING_AUTH_DEST_KEY)) {
                savePendingAuthDest(appState.initialDeepLink);
            }
        } catch (_) {}
    }

    updateAuthUI();
    openLoginView();
}

const cloud = createCloudBridge({
    onUserChanged: (user) => handleAuthStateChanged(user)
});

/* ---------------- Navigation & Topbar ---------------- */

function clearAutoFinishTimer() {
    if (appState.autoFinishTimer) {
        clearTimeout(appState.autoFinishTimer);
        appState.autoFinishTimer = null;
    }
}

function setView(viewId) {
    clearAutoFinishTimer();
    closeFinishModal();
    closeImageZoom();
    document.querySelectorAll(".view").forEach((el) => el.classList.remove("is-active"));
    const target = document.getElementById(viewId);
    if (target) target.classList.add("is-active");

    const isQuestion = viewId === "view-question";
    document.getElementById("main-topbar").style.display = isQuestion ? "none" : "";
    const shell = document.getElementById("app-shell");
    shell.classList.toggle("is-question-shell", isQuestion);
}

function navigateTo(navKey) {
    stopSessionTimer();
    appState.activeNav = navKey;
    document.querySelectorAll("#main-nav .text-link").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.nav === navKey);
    });

    if (navKey === "home") {
        setView("view-home");
        renderHome();
    } else if (navKey === "history") {
        setView("view-history");
        renderHistory();
    } else if (navKey === "favorites") {
        setView("view-favorites");
        renderFavorites();
    } else if (navKey === "mistakes") {
        appState.mistakesSubject = null;
        appState.mistakesCategory = "all";
        setView("view-mistakes");
        renderMistakes();
    } else if (navKey === "stats") {
        setView("view-stats");
        renderStats();
    }
}

/* ---------------- Auth & Setup Config UI ---------------- */

function parseRawConfigSnippet(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return null;
    try {
        const j = JSON.parse(trimmed);
        if (j && j.apiKey) return j;
    } catch (_) { }
    const extract = (key) => {
        const m = trimmed.match(new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']+)["']`));
        return m ? m[1].trim() : "";
    };
    const apiKey = extract("apiKey");
    const appId = extract("appId");
    if (!apiKey || !appId) return null;
    return {
        apiKey,
        authDomain: extract("authDomain") || "solvey-4cc26.firebaseapp.com",
        projectId: extract("projectId") || "solvey-4cc26",
        storageBucket: extract("storageBucket") || "solvey-4cc26.firebasestorage.app",
        messagingSenderId: extract("messagingSenderId"),
        appId
    };
}

function getUserFirstName(user) {
    if (!user) return "";
    const full = String(user.displayName || "").trim();
    if (full) return full.split(/\s+/)[0];
    const email = String(user.email || "").trim();
    if (email) return email.split("@")[0];
    return "Account";
}

function formatAuthErrorMessage(err) {
    const code = (err && err.code) || "";
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        return "Sign-in was cancelled. Please try again.";
    }
    if (code === "auth/unauthorized-domain") {
        return "This domain is not authorized in Firebase Authentication.";
    }
    if (code === "auth/network-request-failed") {
        return "Network error during sign-in. Please check your connection and try again.";
    }
    return (err && err.message) || "Google sign-in failed. Please try again.";
}

function updateAuthUI() {
    const signInBtn = document.getElementById("topbar-signin-btn");
    const accountChip = document.getElementById("topbar-account-chip");
    const avatarImg = document.getElementById("topbar-user-avatar");
    const fallbackEl = document.getElementById("topbar-user-fallback");
    const userLbl = document.getElementById("topbar-user-label");
    const authPanel = document.getElementById("auth-prompt-panel");
    const setupPanel = document.getElementById("firebase-setup-panel");

    if (!cloud.bridge.ready) {
        if (setupPanel) setupPanel.style.display = "block";
        if (signInBtn) signInBtn.style.display = "none";
        if (accountChip) accountChip.style.display = "none";
        if (authPanel) authPanel.style.display = "none";
        return;
    }

    if (setupPanel) setupPanel.style.display = "none";
    const user = cloud.bridge.user;
    if (user) {
        if (signInBtn) signInBtn.style.display = "none";
        const firstName = getUserFirstName(user);
        if (userLbl) userLbl.textContent = firstName;
        if (fallbackEl) fallbackEl.textContent = firstName.charAt(0).toUpperCase();

        if (avatarImg && fallbackEl) {
            if (user.photoURL) {
                avatarImg.src = user.photoURL;
                avatarImg.alt = firstName;
                avatarImg.style.display = "block";
                fallbackEl.style.display = "none";
                avatarImg.onerror = () => {
                    avatarImg.style.display = "none";
                    fallbackEl.style.display = "inline-flex";
                };
            } else {
                avatarImg.style.display = "none";
                fallbackEl.style.display = "inline-flex";
            }
        }
        if (accountChip) accountChip.style.display = "inline-flex";
        if (authPanel) authPanel.style.display = "none";
    } else {
        if (signInBtn) signInBtn.style.display = "inline-flex";
        if (accountChip) accountChip.style.display = "none";
        if (authPanel) {
            const dismissed = sessionStorage.getItem("solvey_dismiss_auth") === "1";
            authPanel.style.display = dismissed ? "none" : "flex";
        }
    }
}

async function handleGoogleSignIn() {
    const statusEl = document.getElementById("auth-status");
    const loginBtn = document.getElementById("login-google-btn");
    const loginBtnLbl = document.getElementById("login-google-btn-label");
    const loginErr = document.getElementById("login-error-msg");

    if (loginErr) {
        loginErr.textContent = "";
        loginErr.style.display = "none";
    }
    if (loginBtn) {
        loginBtn.disabled = true;
        loginBtn.classList.add("is-loading");
    }
    if (loginBtnLbl) loginBtnLbl.textContent = "Signing in...";

    try {
        if (statusEl) {
            statusEl.className = "status-note";
            statusEl.textContent = "Opening Google sign-in...";
        }
        await cloud.signInGoogle();
        if (statusEl) statusEl.textContent = "";
    } catch (err) {
        const msg = formatAuthErrorMessage(err);
        if (loginErr) {
            loginErr.textContent = msg;
            loginErr.style.display = "block";
        }
        if (statusEl) {
            statusEl.className = "status-note is-error";
            statusEl.textContent = msg;
        }
    } finally {
        if (loginBtn) {
            loginBtn.disabled = false;
            loginBtn.classList.remove("is-loading");
        }
        if (loginBtnLbl) loginBtnLbl.textContent = "Continue with Google";
    }
}

/* ---------------- Data Helpers ---------------- */

let modulesPreloadPromise = null;

async function preloadAllModules() {
    if (appState.modulesPreloaded) return;
    if (modulesPreloadPromise) return modulesPreloadPromise;
    modulesPreloadPromise = Promise.all(
        YEAR5_MODULES.map(async (mod) => {
            await cloud.loadModuleTree(mod, appState.modulesCache, appState.cloudChecked);
        })
    ).then(() => {
        appState.modulesPreloaded = true;
        if (isUserSignedIn()) {
            renderHome();
            populateFavoritesSubjectFilter();
            if (appState.activeNav === "stats") renderStats();
            if (appState.activeNav === "mistakes") renderMistakes();
        }
    });
    return modulesPreloadPromise;
}

function getModuleStats(mod) {
    const tree = appState.modulesCache[mod.key];
    if (!tree) return { total: 0, solved: 0, wrong: 0 };
    const qs = extractQuestions(tree);
    let solved = 0;
    let wrong = 0;
    for (const q of qs) {
        const qid = getQuestionId(q, mod.key);
        const st = appState.store.answered[qid];
        if (st === "correct") solved++;
        else if (st === "wrong") {
            solved++;
            wrong++;
        }
    }
    return { total: qs.length, solved, wrong };
}

function getQuestionCorrectIndex(q) {
    if (!q) return -1;
    if (typeof q.a === "number") return q.a;
    const opts = Array.isArray(q.o) ? q.o : [];
    const idx = opts.findIndex((o) => String(o).trim() === String(q.a).trim());
    return idx >= 0 ? idx : parseInt(q.a, 10);
}

/* ---------------- Study Tracking & Lesson Stats Helpers ---------------- */

function getLocalDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

function shiftLocalDateKey(dateKey, deltaDays) {
    const parts = String(dateKey || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return "";
    const dt = new Date(parts[0], parts[1] - 1, parts[2] + deltaDays);
    return getLocalDateKey(dt);
}

function recordDailySolved(count = 1) {
    if (count <= 0) return;
    if (!appState.store.dailyLog || typeof appState.store.dailyLog !== "object") {
        appState.store.dailyLog = {};
    }
    const key = getLocalDateKey();
    appState.store.dailyLog[key] = (Number(appState.store.dailyLog[key]) || 0) + count;
}

function getStudyStreak() {
    const log = appState.store.dailyLog || {};
    const todayKey = getLocalDateKey();
    const solvedToday = Number(log[todayKey]) || 0;
    let cursor = todayKey;
    let atRisk = false;

    if (solvedToday <= 0) {
        cursor = shiftLocalDateKey(todayKey, -1);
        if ((Number(log[cursor]) || 0) <= 0) {
            return { streak: 0, solvedToday: 0, atRisk: false };
        }
        atRisk = true;
    }

    let streak = 0;
    while (cursor && (Number(log[cursor]) || 0) > 0 && streak < 3650) {
        streak++;
        cursor = shiftLocalDateKey(cursor, -1);
    }
    return { streak, solvedToday, atRisk };
}

function getDaysUntilExam(examDateStr) {
    if (!examDateStr) return null;
    const parts = String(examDateStr).split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    const now = new Date();
    const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const examMs = new Date(parts[0], parts[1] - 1, parts[2]).getTime();
    return Math.round((examMs - todayMs) / 86400000);
}

function getTotalBankStats() {
    let total = 0;
    let solved = 0;
    let wrong = 0;
    for (const mod of YEAR5_MODULES) {
        const st = getModuleStats(mod);
        total += st.total;
        solved += st.solved;
        wrong += st.wrong;
    }
    return { total, solved, remaining: Math.max(0, total - solved), wrong };
}

function getModuleLessonStats(mod) {
    const tree = appState.modulesCache[mod.key];
    if (!tree) return [];
    const items = [];
    const chapterKeys = Object.keys(tree).sort();

    for (const ck of chapterKeys) {
        const val = tree[ck];
        const cleanChap = ck.replace(/^\d+\.\s*/, "");
        if (val && typeof val === "object" && !Array.isArray(val)) {
            const subKeys = Object.keys(val).sort();
            for (const sk of subKeys) {
                const cleanSub = sk.replace(/^\d+\.\s*/, "");
                items.push({
                    lessonId: `${ck}___${sk}`,
                    lessonLabel: cleanSub,
                    chapterLabel: `${cleanChap} / ${cleanSub}`,
                    node: val[sk]
                });
            }
        } else {
            items.push({
                lessonId: ck,
                lessonLabel: cleanChap,
                chapterLabel: cleanChap,
                node: val
            });
        }
    }

    return items.map((it) => {
        const qs = extractQuestions(it.node, it.chapterLabel);
        let correct = 0;
        let wrong = 0;
        let wrongAttempts = 0;
        for (const q of qs) {
            const qid = getQuestionId(q, mod.key);
            const st = appState.store.answered[qid];
            if (st === "correct") correct++;
            else if (st === "wrong") wrong++;
            wrongAttempts += Number(appState.store.wrongCounts[qid]) || 0;
        }
        const solved = correct + wrong;
        const accuracy = solved > 0 ? Math.round((correct / solved) * 100) : null;
        return {
            mod,
            lessonId: it.lessonId,
            lessonLabel: it.lessonLabel,
            chapterLabel: it.chapterLabel,
            node: it.node,
            total: qs.length,
            solved,
            correct,
            wrong,
            wrongAttempts,
            accuracy
        };
    }).filter((l) => l.total > 0);
}

function getAllLessonStats() {
    const all = [];
    for (const mod of YEAR5_MODULES) {
        all.push(...getModuleLessonStats(mod));
    }
    return all;
}

function getWeakestLessons(allLessons = null) {
    const list = allLessons || getAllLessonStats();
    const solvedLessons = list.filter((l) => l.solved > 0);
    let weak = solvedLessons.filter((l) => l.accuracy < 100 || l.wrong > 0);
    if (!weak.length) {
        weak = solvedLessons.filter((l) => l.wrongAttempts > 0);
    }
    return weak.sort((a, b) => {
        if (a.accuracy !== b.accuracy) return a.accuracy - b.accuracy;
        if (b.wrong !== a.wrong) return b.wrong - a.wrong;
        if (b.wrongAttempts !== a.wrongAttempts) return b.wrongAttempts - a.wrongAttempts;
        return b.solved - a.solved;
    });
}

function normalizeSessionState(raw) {
    const queue = Array.isArray(raw && raw.queue) ? raw.queue : [];
    const qLen = queue.length;
    const answers = Array.isArray(raw.answers) && raw.answers.length === qLen
        ? raw.answers.slice()
        : new Array(qLen).fill(null);
    const struck = Array.isArray(raw.struck) && raw.struck.length === qLen
        ? raw.struck.map((a) => (Array.isArray(a) ? a.slice() : []))
        : queue.map(() => []);
    const flagged = Array.isArray(raw.flagged) && raw.flagged.length === qLen
        ? raw.flagged.map(Boolean)
        : new Array(qLen).fill(false);
    const skipped = Array.isArray(raw.skipped) && raw.skipped.length === qLen
        ? raw.skipped.map((v, i) => Boolean(v) && answers[i] === null)
        : new Array(qLen).fill(false);
    const idx = Math.max(0, Math.min(qLen - 1, parseInt(raw.index, 10) || 0));

    return {
        ...raw,
        queue,
        answers,
        struck,
        flagged,
        skipped,
        index: idx,
        reviewSkippedMode: Boolean(raw.reviewSkippedMode),
        strikeMode: false
    };
}

function saveActiveSessionDraft() {
    const uid = getCurrentUid();
    if (!uid) return;
    const key = `${ACTIVE_SESSION_STORAGE_KEY}_${uid}`;
    try {
        if (!appState.session) {
            localStorage.removeItem(key);
            return;
        }
        const snap = {
            ...appState.session,
            savedAt: Date.now()
        };
        delete snap.strikeMode;
        localStorage.setItem(key, JSON.stringify(snap));
    } catch (_) {}
}

function loadActiveSessionDraft(uid = getCurrentUid()) {
    if (!uid) return null;
    try {
        const key = `${ACTIVE_SESSION_STORAGE_KEY}_${uid}`;
        let raw = localStorage.getItem(key);
        if (!raw) {
            const legacy = localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
            if (legacy) {
                localStorage.setItem(key, legacy);
                localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
                raw = legacy;
            }
        }
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.queue) && parsed.queue.length > 0) {
            return normalizeSessionState(parsed);
        }
    } catch (_) {}
    return null;
}

function clearActiveSessionDraft(uid = getCurrentUid()) {
    if (!uid) return;
    try {
        localStorage.removeItem(`${ACTIVE_SESSION_STORAGE_KEY}_${uid}`);
    } catch (_) {}
}

function startWeakLessonsSession(singleLesson = null, weakListOverride = null) {
    if (!requireAuthFor({
        type: "weak_lessons",
        modKey: singleLesson?.mod?.key || null,
        lessonId: singleLesson?.lessonId || null
    })) return;
    const targets = singleLesson
        ? [singleLesson]
        : (Array.isArray(weakListOverride) && weakListOverride.length ? weakListOverride : getWeakestLessons().slice(0, 6));
    if (!targets.length) return;

    const wrongPool = [];
    const unsolvedPool = [];
    const restPool = [];
    const seen = new Set();

    for (const lesson of targets) {
        const qs = extractQuestions(lesson.node, lesson.chapterLabel);
        for (const q of qs) {
            const qid = getQuestionId(q, lesson.mod.key);
            if (seen.has(qid)) continue;
            seen.add(qid);
            const item = {
                ...q,
                _qid: qid,
                _moduleKey: lesson.mod.key,
                _chapter: q._chapter || lesson.chapterLabel
            };
            const st = appState.store.answered[qid];
            if (st === "wrong") wrongPool.push(item);
            else if (!st) unsolvedPool.push(item);
            else restPool.push(item);
        }
    }

    const combined = [
        ...orderQuestions(wrongPool, "hardest"),
        ...orderQuestions(unsolvedPool, "random"),
        ...orderQuestions(restPool, "hardest")
    ];

    const queue = combined.slice(0, 20).map((q) => prepareQuestionForSession(q, false));
    if (!queue.length) return;

    const settings = {
        source: "all",
        countType: String(queue.length),
        customCount: queue.length,
        order: "hardest",
        mode: "learning",
        timerType: "off",
        timerValue: 60,
        shuffleOptions: false
    };

    appState.session = normalizeSessionState({
        id: `sess_${Date.now()}`,
        modKey: singleLesson ? singleLesson.mod.key : "weak_lessons",
        modTitle: singleLesson ? `${singleLesson.mod.title} · ${singleLesson.lessonLabel}` : "Weak lessons",
        settings,
        queue,
        answers: new Array(queue.length).fill(null),
        struck: queue.map(() => []),
        flagged: new Array(queue.length).fill(false),
        skipped: new Array(queue.length).fill(false),
        index: 0,
        elapsedSec: 0,
        qTimeLeft: 0,
        sessionTimeLeft: 0,
        reviewSkippedMode: false,
        strikeMode: false
    });

    saveActiveSessionDraft();
    openQuestionScreen();
}

/* ---------------- SCREEN 1: HOME ---------------- */

function renderStudyTracker() {
    const store = appState.store;
    const goal = Math.max(1, parseInt(store.dailyGoal, 10) || 30);
    const { streak, solvedToday, atRisk } = getStudyStreak();
    const bank = getTotalBankStats();

    const goalText = document.getElementById("tracker-goal-text");
    const goalBar = document.getElementById("tracker-goal-bar");
    const goalSub = document.getElementById("tracker-goal-sub");
    const goalInput = document.getElementById("tracker-goal-input");
    if (goalText) goalText.textContent = `${solvedToday} / ${goal} questions`;
    if (goalBar) goalBar.style.width = `${Math.min(100, (solvedToday / goal) * 100)}%`;
    if (goalSub) {
        if (solvedToday >= goal) goalSub.textContent = "Daily goal reached!";
        else if (solvedToday > 0) goalSub.textContent = `${goal - solvedToday} left for today`;
        else goalSub.textContent = "Solve a question to start the day";
    }
    if (goalInput && document.activeElement !== goalInput) goalInput.value = String(goal);

    const streakVal = document.getElementById("tracker-streak-value");
    const streakSub = document.getElementById("tracker-streak-sub");
    if (streakVal) streakVal.textContent = `${streak} ${streak === 1 ? "day" : "days"}`;
    if (streakSub) {
        if (solvedToday >= goal) streakSub.textContent = "Daily goal reached!";
        else if (solvedToday > 0) streakSub.textContent = "Active today";
        else if (streak > 0 && atRisk) streakSub.textContent = "Solve 1 question today to keep it";
        else streakSub.textContent = "Solve 1 question today";
    }

    const examVal = document.getElementById("tracker-exam-value");
    const examSub = document.getElementById("tracker-exam-sub");
    const examEditBtn = document.getElementById("tracker-exam-edit-btn");
    const examInput = document.getElementById("tracker-exam-input");
    const daysLeft = getDaysUntilExam(store.examDate);

    if (examInput && document.activeElement !== examInput) {
        examInput.value = store.examDate || "";
    }
    if (daysLeft === null) {
        if (examVal) examVal.textContent = "No date set";
        if (examSub) examSub.textContent = "Set your exam date for daily target";
        if (examEditBtn) examEditBtn.textContent = "Set date";
    } else {
        if (examEditBtn) examEditBtn.textContent = "Edit";
        if (daysLeft > 0) {
            if (examVal) examVal.textContent = `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left`;
            if (examSub) {
                if (bank.total === 0) examSub.textContent = "Loading question bank...";
                else if (bank.remaining === 0) examSub.textContent = "All questions solved!";
                else examSub.textContent = `Need ${Math.ceil(bank.remaining / daysLeft)} Q/day (${bank.remaining} left)`;
            }
        } else if (daysLeft === 0) {
            if (examVal) examVal.textContent = "Exam is today";
            if (examSub) examSub.textContent = bank.remaining > 0 ? `${bank.remaining} unsolved left` : "All questions solved!";
        } else {
            if (examVal) examVal.textContent = "Exam passed";
            if (examSub) examSub.textContent = "Update or clear your exam date";
        }
    }

    const weakRow = document.getElementById("tracker-weak-row");
    const weakSub = document.getElementById("home-weak-sub");
    if (weakRow && weakSub) {
        const weak = getWeakestLessons();
        if (weak.length > 0) {
            const top = weak[0];
            weakSub.textContent = `Weakest: ${top.lessonLabel} (${top.accuracy}% accuracy · ${top.wrong} wrong)`;
            weakRow.style.display = "flex";
        } else {
            weakRow.style.display = "none";
        }
    }
}

function getLastStudiedModule() {
    const ls = appState.store.lastStudy;
    if (ls && ls.modKey) {
        const found = YEAR5_MODULES.find((m) => m.key === ls.modKey);
        if (found) return found;
    }
    const hist = appState.store.history || [];
    for (const h of hist) {
        const found = YEAR5_MODULES.find((m) => m.key === h.modKey);
        if (found) return found;
    }
    return null;
}

function renderUnfinishedStrip() {
    const strip = document.getElementById("unfinished-strip");
    const list = document.getElementById("unfinished-list");
    const pending = appState.store.pendingSessions || [];

    if (pending.length) {
        strip.style.display = "block";
        list.innerHTML = "";

        const p = pending[0];
        const card = document.createElement("div");
        card.className = "unfinished-card";

        const info = document.createElement("div");
        info.className = "unfinished-info";
        const title = document.createElement("span");
        title.className = "unfinished-title";
        title.textContent = `Continue where you left off: ${p.modTitle || p.modKey}`;

        const sub = document.createElement("span");
        sub.className = "unfinished-sub tabular";
        const answeredSoFar = (p.answers || []).filter((a) => a !== null).length;
        const modMeta = YEAR5_MODULES.find((m) => m.key === p.modKey);
        const catTxt = modMeta ? CATEGORY_LABELS[modMeta.category] : "";
        const modeTxt = p.settings && p.settings.mode === "exam" ? "Exam" : "Learning";
        sub.textContent = `${catTxt ? catTxt + " · " : ""}${modeTxt} · ${answeredSoFar} / ${(p.queue || []).length} answered`;

        info.appendChild(title);
        info.appendChild(sub);

        const actions = document.createElement("div");
        actions.className = "unfinished-actions";

        const disBtn = document.createElement("button");
        disBtn.type = "button";
        disBtn.className = "text-link";
        disBtn.textContent = "Discard";
        disBtn.addEventListener("click", () => {
            appState.store.pendingSessions = appState.store.pendingSessions.filter((x) => x.id !== p.id);
            cloud.scheduleSync(appState.store);
            renderUnfinishedStrip();
        });

        const resBtn = document.createElement("button");
        resBtn.type = "button";
        resBtn.className = "flat-btn is-primary";
        resBtn.textContent = "Resume";
        resBtn.addEventListener("click", () => resumePendingSession(p.id));

        actions.appendChild(disBtn);
        actions.appendChild(resBtn);

        card.appendChild(info);
        card.appendChild(actions);
        list.appendChild(card);
        return;
    }

    const lastMod = getLastStudiedModule();
    if (!lastMod) {
        strip.style.display = "none";
        list.innerHTML = "";
        return;
    }

    strip.style.display = "block";
    list.innerHTML = "";
    const stats = getModuleStats(lastMod);

    const card = document.createElement("div");
    card.className = "unfinished-card";

    const info = document.createElement("div");
    info.className = "unfinished-info";
    const title = document.createElement("span");
    title.className = "unfinished-title";
    title.textContent = `Continue where you left off: ${lastMod.title}`;

    const sub = document.createElement("span");
    sub.className = "unfinished-sub tabular";
    const catTxt = CATEGORY_LABELS[lastMod.category] || "";
    sub.textContent = stats.total > 0
        ? `${catTxt} · ${stats.solved} / ${stats.total} solved`
        : catTxt;

    info.appendChild(title);
    info.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "unfinished-actions";

    const contBtn = document.createElement("button");
    contBtn.type = "button";
    contBtn.className = "flat-btn is-primary";
    contBtn.textContent = "Continue";
    contBtn.addEventListener("click", () => openSessionSetup(lastMod));

    actions.appendChild(contBtn);
    card.appendChild(info);
    card.appendChild(actions);
    list.appendChild(card);
}

function createSubjectCoverButton({ title, subjectId, ariaLabel, onClick }) {
    const coverBtn = document.createElement("button");
    coverBtn.type = "button";
    coverBtn.className = "module-card-cover-btn";
    coverBtn.setAttribute("aria-label", ariaLabel || `Open ${title}`);
    coverBtn.addEventListener("click", onClick);

    const bannerSrc = SUBJECT_BANNERS[subjectId] || SUBJECT_BANNERS[title] || "";
    if (bannerSrc) {
        const media = document.createElement("div");
        media.className = "module-card-media";
        const img = document.createElement("img");
        img.className = "module-card-img";
        img.src = bannerSrc;
        img.srcset = `${bannerSrc} 1x, ${bannerSrc} 2x`;
        img.alt = `${title} module cover`;
        img.loading = "lazy";
        img.decoding = "async";
        img.width = 1280;
        img.height = 720;
        media.appendChild(img);

        const scrim = document.createElement("div");
        scrim.className = "module-card-cover-scrim";
        scrim.setAttribute("aria-hidden", "true");
        media.appendChild(scrim);

        const overlayTitle = document.createElement("span");
        overlayTitle.className = "module-card-cover-title";
        overlayTitle.textContent = title;
        media.appendChild(overlayTitle);

        coverBtn.appendChild(media);
    }
    return coverBtn;
}

function renderHome() {
    renderStudyTracker();
    renderUnfinishedStrip();

    const grid = document.getElementById("subject-table");
    const statusEl = document.getElementById("home-status");
    if (!grid) return;
    grid.innerHTML = "";

    // Group YEAR5_MODULES by subject into one card per module
    const categories = [];
    const subjectOrder = [];
    const bySubject = new Map();

    for (const mod of YEAR5_MODULES) {
        if (!categories.includes(mod.category)) categories.push(mod.category);
        const sid = mod.subjectKey || mod.title;
        if (!bySubject.has(sid)) {
            bySubject.set(sid, { subjectId: sid, title: mod.title, byCat: {} });
            subjectOrder.push(sid);
        }
        bySubject.get(sid).byCat[mod.category] = mod;
    }

    const term = appState.search.trim().toLowerCase();
    const visibleSubjects = subjectOrder
        .map((sid) => bySubject.get(sid))
        .filter((grp) => !term || grp.title.toLowerCase().includes(term));

    if (visibleSubjects.length === 0) {
        statusEl.textContent = "No matching subjects.";
        return;
    }
    statusEl.textContent = "";

    visibleSubjects.forEach((grp) => {
        const availableMods = categories.map((cat) => grp.byCat[cat]).filter(Boolean);
        const primaryMod = availableMods[0];
        if (!primaryMod) return;

        let totalSolved = 0;
        availableMods.forEach((mod) => {
            const st = getModuleStats(mod);
            totalSolved += st.solved;
        });

        const card = document.createElement("article");
        card.className = "module-card";

        card.appendChild(createSubjectCoverButton({
            title: grp.title,
            subjectId: grp.subjectId,
            ariaLabel: `Open ${grp.title}`,
            onClick: () => openSessionSetup(primaryMod)
        }));

        const body = document.createElement("div");
        body.className = "module-card-body";

        const titleBtn = document.createElement("button");
        titleBtn.type = "button";
        titleBtn.className = "module-card-title-btn";
        titleBtn.addEventListener("click", () => openSessionSetup(primaryMod));

        const titleEl = document.createElement("h2");
        titleEl.className = "module-card-title";
        titleEl.textContent = grp.title;
        titleBtn.appendChild(titleEl);

        const meta = document.createElement("div");
        meta.className = "module-card-meta tabular";
        meta.textContent = `${availableMods.length} ${availableMods.length === 1 ? "exam" : "exams"} · ${totalSolved} solved`;

        const chipsRow = document.createElement("div");
        chipsRow.className = "module-chips-row";

        categories.forEach((cat) => {
            const mod = grp.byCat[cat];
            const label = CATEGORY_LABELS[cat] || cat;
            if (!mod) {
                const dimChip = document.createElement("span");
                dimChip.className = "module-chip is-disabled";
                dimChip.setAttribute("aria-disabled", "true");
                dimChip.textContent = label;
                chipsRow.appendChild(dimChip);
                return;
            }
            const chipBtn = document.createElement("button");
            chipBtn.type = "button";
            chipBtn.className = "module-chip";
            chipBtn.textContent = label;
            chipBtn.setAttribute("aria-label", `${grp.title} ${label}`);
            chipBtn.addEventListener("click", () => openSessionSetup(mod));
            chipsRow.appendChild(chipBtn);
        });

        body.appendChild(titleBtn);
        body.appendChild(meta);
        body.appendChild(chipsRow);
        card.appendChild(body);
        grid.appendChild(card);
    });
}

/* ---------------- SCREEN 2: SESSION SETUP ---------------- */

async function openSessionSetup(mod, presetOverride = null) {
    if (!mod) return;
    if (!requireAuthFor({ type: "setup", modKey: mod.key, presetOverride })) return;
    await cloud.loadModuleTree(mod, appState.modulesCache, appState.cloudChecked);
    const tree = appState.modulesCache[mod.key] || {};
    const chapterKeys = Object.keys(tree).sort();

    const groups = [];
    const allSubIds = [];
    chapterKeys.forEach((ck) => {
        const val = tree[ck];
        const cleanChap = ck.replace(/^\d+\.\s*/, "");
        if (val && typeof val === "object" && !Array.isArray(val)) {
            const subKeys = Object.keys(val).sort();
            const items = subKeys.map((sk) => {
                const id = `${ck}___${sk}`;
                allSubIds.push(id);
                return {
                    id,
                    chapKey: ck,
                    subKey: sk,
                    label: sk.replace(/^\d+\.\s*/, ""),
                    chapterLabel: `${cleanChap} / ${sk.replace(/^\d+\.\s*/, "")}`,
                    node: val[sk]
                };
            });
            groups.push({ key: ck, label: cleanChap, items });
        } else {
            allSubIds.push(ck);
            groups.push({
                key: ck,
                label: cleanChap,
                items: [{
                    id: ck,
                    chapKey: ck,
                    subKey: null,
                    label: cleanChap,
                    chapterLabel: cleanChap,
                    node: val
                }]
            });
        }
    });

    const defaultSettings = presetOverride || {
        source: "unsolved",
        countType: "10",
        customCount: 15,
        order: "random",
        mode: "learning",
        timerType: "off",
        timerValue: 60,
        shuffleOptions: false
    };

    appState.setup = {
        mod,
        tree,
        groups,
        allSubIds,
        selectedLessons: new Set(allSubIds),
        expandedChapters: new Set(chapterKeys),
        search: "",
        settings: { ...defaultSettings }
    };

    document.getElementById("setup-subject-title").textContent = mod.title;
    document.getElementById("lesson-search-input").value = "";
    document.getElementById("preset-status").textContent = "";

    const switchEl = document.getElementById("setup-type-switch");
    if (switchEl) {
        switchEl.innerHTML = "";
        const siblingMods = YEAR5_MODULES.filter((m) => (m.subjectKey || m.title) === (mod.subjectKey || mod.title));
        siblingMods.forEach((sm) => {
            const sb = document.createElement("button");
            sb.type = "button";
            sb.className = `setup-type-btn${sm.key === mod.key ? " is-active" : ""}`;
            sb.textContent = CATEGORY_LABELS[sm.category] || sm.category;
            sb.addEventListener("click", () => {
                if (sm.key === mod.key) return;
                const preserved = appState.setup ? { ...appState.setup.settings } : null;
                openSessionSetup(sm, preserved);
            });
            switchEl.appendChild(sb);
        });
    }

    setView("view-setup");
    syncSetupControlsToUI();
    renderSetupPresets();
    renderSetupLessons();
}

function getNodeFilteredCount(mod, node, chapterLabel, source) {
    const qs = extractQuestions(node, chapterLabel);
    return qs.filter((q) => {
        const qid = getQuestionId(q, mod.key);
        const st = appState.store.answered[qid];
        if (source === "unsolved") return !st;
        if (source === "mistakes") return st === "wrong";
        if (source === "favorites") return Boolean(appState.store.bookmarked[qid]);
        return true;
    }).length;
}

function getSetupCandidateQuestions() {
    if (!appState.setup) return [];
    const { mod, groups, selectedLessons, settings } = appState.setup;
    const pool = [];
    for (const grp of groups) {
        for (const item of grp.items) {
            if (!selectedLessons.has(item.id)) continue;
            const qs = extractQuestions(item.node, item.chapterLabel);
            for (const q of qs) {
                const qid = getQuestionId(q, mod.key);
                const st = appState.store.answered[qid];
                if (settings.source === "unsolved" && st) continue;
                if (settings.source === "mistakes" && st !== "wrong") continue;
                if (settings.source === "favorites" && !appState.store.bookmarked[qid]) continue;
                pool.push({
                    ...q,
                    _qid: qid,
                    _moduleKey: mod.key
                });
            }
        }
    }
    return pool;
}

function syncSetupControlsToUI() {
    if (!appState.setup) return;
    const s = appState.setup.settings;

    const markGroup = (id, val) => {
        document.querySelectorAll(`#${id} .seg-btn`).forEach((b) => {
            b.classList.toggle("is-active", b.dataset.val === String(val));
        });
    };

    markGroup("setup-source-group", s.source);
    markGroup("setup-count-group", s.countType);
    markGroup("setup-order-group", s.order);
    markGroup("setup-mode-group", s.mode);
    markGroup("setup-timer-group", s.timerType);

    const customWrap = document.getElementById("setup-custom-count-wrap");
    customWrap.style.display = s.countType === "custom" ? "block" : "none";
    document.getElementById("setup-custom-count-input").value = s.customCount || 15;

    const timerWrap = document.getElementById("setup-timer-value-wrap");
    const timerLabel = document.getElementById("setup-timer-label");
    const timerInput = document.getElementById("setup-timer-input");
    if (s.timerType === "off") {
        timerWrap.style.display = "none";
    } else {
        timerWrap.style.display = "block";
        timerLabel.textContent = s.timerType === "per_question" ? "Seconds per question" : "Minutes for session";
        timerInput.value = s.timerValue;
    }

    document.getElementById("setup-shuffle-options").checked = Boolean(s.shuffleOptions);
    updateSetupOneLineSummary();
}

function renderSetupLessons() {
    const listEl = document.getElementById("lessons-list");
    if (!appState.setup || !listEl) return;
    listEl.innerHTML = "";

    const { mod, groups, allSubIds, selectedLessons, search, settings } = appState.setup;
    const term = search.trim().toLowerCase();

    groups.forEach((grp) => {
        const chapMatches = !term || grp.label.toLowerCase().includes(term);
        const matchingItems = chapMatches
            ? grp.items
            : grp.items.filter((it) => it.label.toLowerCase().includes(term));
        if (!matchingItems.length) return;

        const hasNestedSubtopics = grp.items.length > 1 || (grp.items[0] && grp.items[0].subKey !== null);
        const selectedInGroup = grp.items.filter((it) => selectedLessons.has(it.id)).length;
        const allInGroup = selectedInGroup === grp.items.length && grp.items.length > 0;
        const partialInGroup = selectedInGroup > 0 && selectedInGroup < grp.items.length;

        const groupCount = grp.items.reduce(
            (sum, it) => sum + getNodeFilteredCount(mod, it.node, it.chapterLabel, settings.source),
            0
        );

        const groupWrap = document.createElement("div");
        groupWrap.className = "lesson-group";

        const headerBtn = document.createElement("button");
        headerBtn.type = "button";
        headerBtn.className = "lesson-row-btn is-group";

        const left = document.createElement("div");
        left.className = "lesson-row-left";

        const checkBox = document.createElement("span");
        checkBox.className = `lesson-check${allInGroup ? " is-checked" : (partialInGroup ? " is-indeterminate" : "")}`;
        if (allInGroup) {
            checkBox.innerHTML = `<svg class="icon" style="width:12px;height:12px;" viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"></path></svg>`;
        } else if (partialInGroup) {
            checkBox.innerHTML = `<svg class="icon" style="width:12px;height:12px;" viewBox="0 0 24 24"><path d="M5 12h14"></path></svg>`;
        }

        const label = document.createElement("span");
        label.textContent = grp.label;

        left.appendChild(checkBox);
        left.appendChild(label);

        const countSpan = document.createElement("span");
        countSpan.className = "lesson-count tabular";
        countSpan.textContent = `${groupCount}`;

        headerBtn.appendChild(left);
        headerBtn.appendChild(countSpan);

        headerBtn.addEventListener("click", () => {
            if (allInGroup) {
                grp.items.forEach((it) => selectedLessons.delete(it.id));
            } else {
                grp.items.forEach((it) => selectedLessons.add(it.id));
            }
            renderSetupLessons();
        });

        groupWrap.appendChild(headerBtn);

        if (hasNestedSubtopics) {
            matchingItems.forEach((item) => {
                const isSel = selectedLessons.has(item.id);
                const itemCount = getNodeFilteredCount(mod, item.node, item.chapterLabel, settings.source);

                const subBtn = document.createElement("button");
                subBtn.type = "button";
                subBtn.className = "lesson-row-btn is-child";

                const sLeft = document.createElement("div");
                sLeft.className = "lesson-row-left";

                const sCheck = document.createElement("span");
                sCheck.className = `lesson-check${isSel ? " is-checked" : ""}`;
                if (isSel) {
                    sCheck.innerHTML = `<svg class="icon" style="width:12px;height:12px;" viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"></path></svg>`;
                }

                const sLbl = document.createElement("span");
                sLbl.textContent = item.label;

                sLeft.appendChild(sCheck);
                sLeft.appendChild(sLbl);

                const sCnt = document.createElement("span");
                sCnt.className = "lesson-count tabular";
                sCnt.textContent = `${itemCount}`;

                subBtn.appendChild(sLeft);
                subBtn.appendChild(sCnt);

                subBtn.addEventListener("click", () => {
                    if (selectedLessons.has(item.id)) selectedLessons.delete(item.id);
                    else selectedLessons.add(item.id);
                    renderSetupLessons();
                });

                groupWrap.appendChild(subBtn);
            });
        }

        listEl.appendChild(groupWrap);
    });

    const allBtn = document.getElementById("lessons-select-all-btn");
    const allSel = allSubIds.length > 0 && selectedLessons.size === allSubIds.length;
    allBtn.textContent = allSel ? "Clear all" : "Select all";
    document.getElementById("lessons-selected-count").textContent = `${selectedLessons.size} of ${allSubIds.length} selected`;
    updateSetupOneLineSummary();
}

function updateSetupOneLineSummary() {
    if (!appState.setup) return;
    const pool = getSetupCandidateQuestions();
    const s = appState.setup.settings;

    const customInp = document.getElementById("setup-custom-count-input");
    const maxLbl = document.getElementById("setup-custom-max-label");
    if (customInp) customInp.max = String(Math.max(1, pool.length));
    if (maxLbl) maxLbl.textContent = `questions (max ${pool.length})`;

    const requested = s.countType === "all"
        ? pool.length
        : (s.countType === "custom" ? Math.max(1, parseInt(s.customCount, 10) || 10) : parseInt(s.countType, 10));
    const finalCount = Math.min(pool.length, requested);

    const srcMap = { unsolved: "Unsolved", mistakes: "Mistakes", favorites: "Favorites", all: "All" };
    const ordMap = { random: "Random", sequential: "Sequential", hardest: "Hardest first" };
    const modMap = { learning: "Learning", exam: "Exam" };
    const timerTxt = s.timerType === "off"
        ? "No timer"
        : (s.timerType === "per_question" ? `${s.timerValue}s / question` : `${s.timerValue}m session`);

    const summaryEl = document.getElementById("setup-oneline-summary");
    const startBtn = document.getElementById("start-session-btn");

    if (finalCount === 0) {
        summaryEl.textContent = "No matching questions in selected lessons.";
        startBtn.disabled = true;
    } else {
        summaryEl.textContent = `${finalCount} questions · ${srcMap[s.source]} · ${ordMap[s.order]} · ${modMap[s.mode]} · ${timerTxt}`;
        startBtn.disabled = false;
    }
}

function renderSetupPresets() {
    const wrap = document.getElementById("presets-container");
    const list = document.getElementById("presets-list");
    const presets = appState.store.presets || [];
    if (!presets.length) {
        wrap.style.display = "none";
        list.innerHTML = "";
        return;
    }
    wrap.style.display = "block";
    list.innerHTML = "";
    presets.forEach((pr) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "seg-btn";
        btn.textContent = pr.name;
        btn.addEventListener("click", () => {
            if (!appState.setup) return;
            appState.setup.settings = { ...pr.settings };
            syncSetupControlsToUI();
            renderSetupLessons();
        });
        list.appendChild(btn);
    });
}

function saveCurrentPreset() {
    if (!appState.setup) return;
    const s = appState.setup.settings;
    const countPart = s.countType === "all" ? "All" : (s.countType === "custom" ? s.customCount : s.countType);
    const modePart = s.mode === "exam" ? "Exam" : "Learn";
    const name = `${countPart} · ${modePart} · ${s.source}`;

    const presets = appState.store.presets || [];
    const filtered = presets.filter((p) => p.name !== name);
    filtered.unshift({
        id: `preset_${Date.now()}`,
        name,
        settings: { ...s }
    });
    appState.store.presets = filtered.slice(0, 6);
    cloud.scheduleSync(appState.store);
    renderSetupPresets();
    document.getElementById("preset-status").textContent = "Preset saved";
}

function prepareQuestionForSession(q, shuffleOptions) {
    const origOpts = Array.isArray(q.o) ? q.o.slice() : [];
    const origCorrect = getQuestionCorrectIndex(q);

    let mapped = origOpts.map((text, idx) => ({ text, isKey: idx === origCorrect }));
    if (shuffleOptions && mapped.length > 1) {
        for (let i = mapped.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = mapped[i];
            mapped[i] = mapped[j];
            mapped[j] = tmp;
        }
    }

    const correctIndex = mapped.findIndex((m) => m.isKey);
    return {
        _qid: q._qid,
        _moduleKey: q._moduleKey,
        _chapter: q._chapter || "",
        q: q.q || "",
        o: mapped.map((m) => m.text),
        correctIndex,
        explanation: q.explanation || q.exp || q.e || "",
        img: q.img || ""
    };
}

function orderQuestions(pool, order) {
    const copy = pool.slice();
    if (order === "random") {
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const t = copy[i];
            copy[i] = copy[j];
            copy[j] = t;
        }
        return copy;
    }
    if (order === "hardest") {
        return copy.sort((a, b) => {
            const wa = appState.store.wrongCounts[a._qid] || 0;
            const wb = appState.store.wrongCounts[b._qid] || 0;
            const aa = appState.store.attemptCounts[a._qid] || 0;
            const ab = appState.store.attemptCounts[b._qid] || 0;
            const ra = aa > 0 ? wa / aa : (appState.store.answered[a._qid] === "wrong" ? 1 : 0.25);
            const rb = ab > 0 ? wb / ab : (appState.store.answered[b._qid] === "wrong" ? 1 : 0.25);
            if (rb !== ra) return rb - ra;
            return wb - wa;
        });
    }
    return copy; // sequential
}

function startConfiguredSession(customQueue = null) {
    if (!appState.setup) return;
    const { mod, settings } = appState.setup;
    if (!requireAuthFor({ type: "setup", modKey: mod.key, presetOverride: settings })) return;

    let queue;
    if (customQueue) {
        queue = customQueue;
    } else {
        const pool = orderQuestions(getSetupCandidateQuestions(), settings.order);
        const requested = settings.countType === "all"
            ? pool.length
            : (settings.countType === "custom" ? Math.max(1, parseInt(settings.customCount, 10) || 10) : parseInt(settings.countType, 10));
        queue = pool.slice(0, requested).map((q) => prepareQuestionForSession(q, settings.shuffleOptions));
    }

    if (!queue.length) return;

    if (!customQueue) {
        appState.store.lastStudy = {
            modKey: mod.key,
            modTitle: mod.title,
            category: mod.category,
            updatedAt: Date.now()
        };
        cloud.scheduleSync(appState.store);
    }

    appState.session = normalizeSessionState({
        id: `sess_${Date.now()}`,
        modKey: mod.key,
        modTitle: mod.title,
        settings: { ...settings },
        queue,
        answers: new Array(queue.length).fill(null),
        struck: queue.map(() => []),
        flagged: new Array(queue.length).fill(false),
        skipped: new Array(queue.length).fill(false),
        index: 0,
        elapsedSec: 0,
        qTimeLeft: settings.timerType === "per_question" ? (parseInt(settings.timerValue, 10) || 60) : 0,
        sessionTimeLeft: settings.timerType === "session" ? ((parseInt(settings.timerValue, 10) || 20) * 60) : 0,
        reviewSkippedMode: false,
        strikeMode: false
    });

    saveActiveSessionDraft();
    openQuestionScreen();
}

function resumePendingSession(pendingId) {
    if (!requireAuthFor({ type: "resume_pending", pendingId })) return;
    const p = (appState.store.pendingSessions || []).find((x) => x.id === pendingId);
    if (!p) return;
    appState.store.pendingSessions = appState.store.pendingSessions.filter((x) => x.id !== pendingId);
    cloud.scheduleSync(appState.store);

    appState.session = normalizeSessionState(p);
    saveActiveSessionDraft();
    openQuestionScreen();
}

/* ---------------- SCREEN 3: QUESTION ---------------- */

function stopSessionTimer() {
    if (appState.timerInterval) {
        clearInterval(appState.timerInterval);
        appState.timerInterval = null;
    }
}

function startSessionTimer() {
    stopSessionTimer();
    const display = document.getElementById("q-timer-display");
    const sess = appState.session;
    if (!sess) return;

    const type = sess.settings.timerType;
    if (type === "off") {
        display.style.display = "none";
    } else {
        display.style.display = "inline";
        display.textContent = formatDuration(type === "per_question" ? sess.qTimeLeft : sess.sessionTimeLeft);
    }

    appState.timerInterval = setInterval(() => {
        if (!appState.session) return;
        appState.session.elapsedSec++;
        if (appState.session.elapsedSec % 5 === 0) {
            saveActiveSessionDraft();
        }

        if (appState.session.settings.timerType === "per_question") {
            appState.session.qTimeLeft--;
            display.textContent = formatDuration(appState.session.qTimeLeft);
            if (appState.session.qTimeLeft <= 0) {
                if (appState.session.index + 1 < appState.session.queue.length) {
                    jumpToQuestion(appState.session.index + 1);
                } else {
                    finishActiveSession();
                }
            }
        } else if (appState.session.settings.timerType === "session") {
            appState.session.sessionTimeLeft--;
            display.textContent = formatDuration(appState.session.sessionTimeLeft);
            if (appState.session.sessionTimeLeft <= 0) {
                finishActiveSession();
            }
        }
    }, 1000);
}

function openQuestionScreen() {
    if (!requireAuthFor({ type: "resume_draft" })) return;
    setView("view-question");
    document.getElementById("qmap-drawer").classList.remove("is-open");
    renderCurrentQuestion();
    startSessionTimer();
}

function renderQuestionProgressTrack() {
    const track = document.getElementById("q-progress-track");
    const sess = appState.session;
    if (!track || !sess) return;
    track.innerHTML = "";
    track.style.gap = sess.queue.length > 60 ? "0px" : "1px";

    sess.queue.forEach((q, idx) => {
        const seg = document.createElement("div");
        seg.className = "q-progress-seg";
        const ans = sess.answers[idx];
        if (ans !== null) {
            if (sess.settings.mode === "learning") {
                seg.classList.add(ans === q.correctIndex ? "is-correct" : "is-wrong");
            } else {
                seg.classList.add("is-answered");
            }
        } else if (sess.skipped && sess.skipped[idx]) {
            seg.classList.add("is-skipped");
        }
        if (idx === sess.index) seg.classList.add("is-current");
        track.appendChild(seg);
    });
}

function renderQuestionMap() {
    const grid = document.getElementById("qmap-grid");
    const sess = appState.session;
    if (!grid || !sess) return;
    grid.innerHTML = "";

    sess.queue.forEach((q, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "qmap-btn tabular";
        btn.dataset.qidx = String(idx);
        btn.textContent = String(idx + 1);

        const ans = sess.answers[idx];
        if (idx === sess.index) btn.classList.add("is-current");
        if (ans !== null) {
            if (sess.settings.mode === "learning") {
                btn.classList.add(ans === q.correctIndex ? "is-correct" : "is-wrong");
            } else {
                btn.classList.add("is-answered");
            }
        } else if (sess.skipped && sess.skipped[idx]) {
            btn.classList.add("is-skipped");
        }
        if (sess.flagged && sess.flagged[idx]) {
            btn.classList.add("is-flagged");
        }

        btn.addEventListener("click", () => {
            jumpToQuestion(idx);
        });
        grid.appendChild(btn);
    });
    renderQuestionProgressTrack();
}

function renderCurrentQuestion() {
    const sess = appState.session;
    if (!sess) return;
    const q = sess.queue[sess.index];
    const chosen = sess.answers[sess.index];
    const isLearning = sess.settings.mode === "learning";
    const revealed = isLearning && chosen !== null;

    document.getElementById("q-subject-label").textContent = sess.modTitle;
    document.getElementById("q-counter").textContent = `${sess.index + 1} / ${sess.queue.length}`;
    document.getElementById("q-lesson-label").textContent = q._chapter || "";
    document.getElementById("q-mode-badge").textContent = isLearning ? "Learning" : "Exam";

    const stemEl = document.getElementById("q-stem");
    stemEl.textContent = q.q;
    stemEl.setAttribute("dir", hasArabic(q.q) ? "rtl" : "ltr");

    const mediaWrap = document.getElementById("q-media");
    const imgEl = document.getElementById("q-img");
    const imgSrc = resolveMediaPath(q.img);
    if (imgSrc) {
        imgEl.src = imgSrc;
        mediaWrap.style.display = "flex";
    } else {
        imgEl.removeAttribute("src");
        mediaWrap.style.display = "none";
    }

    const optsList = document.getElementById("q-options-list");
    optsList.innerHTML = "";
    const struckArr = sess.struck[sess.index] || [];

    q.o.forEach((optText, idx) => {
        const li = document.createElement("li");
        li.className = `option-row${struckArr.includes(idx) ? " is-struck" : ""}`;

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "option-btn";
        btn.dataset.index = String(idx);
        btn.setAttribute("dir", hasArabic(optText) ? "rtl" : "ltr");

        if (revealed) {
            btn.disabled = true;
            if (idx === q.correctIndex) btn.classList.add("is-correct");
            else if (idx === chosen) btn.classList.add("is-wrong");
        } else if (!isLearning && chosen === idx) {
            btn.classList.add("is-selected");
        }

        const letter = document.createElement("span");
        letter.className = "option-letter";
        letter.textContent = OPTION_LETTERS[idx] || String(idx + 1);

        const textSpan = document.createElement("span");
        textSpan.className = "option-text";
        textSpan.textContent = optText;

        const feedbackWrap = document.createElement("span");
        feedbackWrap.className = "option-feedback";
        feedbackWrap.setAttribute("aria-hidden", "true");
        if (revealed) {
            if (idx === q.correctIndex) {
                feedbackWrap.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24"><path class="opt-check-path" d="M5 13l4 4L19 7"></path></svg><span class="option-feedback-label">Correct</span>`;
            } else if (idx === chosen) {
                feedbackWrap.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"></path></svg><span class="option-feedback-label">Wrong</span>`;
            }
        }

        btn.appendChild(letter);
        btn.appendChild(textSpan);
        btn.appendChild(feedbackWrap);
        btn.addEventListener("click", () => {
            handleOptionSelect(idx);
        });

        const strikeBtn = document.createElement("button");
        strikeBtn.type = "button";
        strikeBtn.className = "option-strike-btn";
        strikeBtn.title = "Strike out option";
        strikeBtn.setAttribute("aria-label", `Strike out option ${OPTION_LETTERS[idx] || idx + 1}`);
        strikeBtn.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9h14M7 12h10M9 15h6"></path></svg>`;
        strikeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleStrikeOption(idx);
        });

        li.appendChild(btn);
        li.appendChild(strikeBtn);
        optsList.appendChild(li);
    });

    // Tools state
    const isFlagged = Boolean(sess.flagged && sess.flagged[sess.index]);
    const revBtn = document.getElementById("tool-review-btn");
    const revLbl = document.getElementById("tool-review-label");
    if (revBtn) revBtn.classList.toggle("is-flagged", isFlagged);
    if (revLbl) revLbl.textContent = isFlagged ? "Marked for review" : "Mark for review";

    const isFav = Boolean(appState.store.bookmarked[q._qid]);
    document.getElementById("tool-fav-btn").classList.toggle("is-flagged", isFav);
    document.getElementById("tool-fav-label").textContent = isFav ? "Favorited" : "Favorite";

    const hasNote = Boolean(appState.store.notes[q._qid] && appState.store.notes[q._qid].text);
    document.getElementById("tool-note-btn").classList.toggle("is-accent", hasNote);
    document.getElementById("tool-note-label").textContent = hasNote ? "Note saved" : "Note";

    updateStrikeModeUI();

    // Drawers closed on question render
    document.getElementById("note-drawer").classList.remove("is-open");
    document.getElementById("report-drawer").classList.remove("is-open");

    // Clear previous live announcement on question render
    const liveEl = document.getElementById("q-answer-live");
    if (liveEl) liveEl.textContent = "";

    // Explanation in learning mode once answered (trimmed so empty/whitespace shows no box)
    const expBlock = document.getElementById("q-explanation-block");
    const expText = document.getElementById("q-explanation-text");
    const cleanExp = (q.explanation || "").trim();
    if (revealed && cleanExp) {
        renderFormattedExplanation(expText, cleanExp);
        expBlock.classList.add("is-visible");
    } else {
        expText.innerHTML = "";
        expBlock.classList.remove("is-visible");
    }

    document.getElementById("q-prev-btn").style.visibility = sess.index === 0 ? "hidden" : "visible";
    updateNavButtonsInPlace();

    renderQuestionMap();
}

function updateNavButtonsInPlace() {
    const sess = appState.session;
    if (!sess) return;
    const isAnswered = sess.answers[sess.index] !== null;
    const isSkipped = !isAnswered && Boolean(sess.skipped && sess.skipped[sess.index]);

    const skipBtn = document.getElementById("q-skip-btn");
    if (skipBtn) {
        skipBtn.disabled = isAnswered;
        skipBtn.classList.toggle("is-skipped", isSkipped);
        const span = skipBtn.querySelector("span");
        if (span) span.textContent = isSkipped ? "Skipped" : "Skip";
    }

    const nextLbl = document.getElementById("q-next-label");
    if (nextLbl) {
        if (sess.reviewSkippedMode) {
            const hasMore = findNextPendingIndex(sess, sess.index) >= 0;
            nextLbl.textContent = hasMore ? "Next" : "Finish";
        } else {
            nextLbl.textContent = sess.index + 1 >= sess.queue.length ? "Finish" : "Next";
        }
    }
}

function updateStrikeModeUI() {
    const ind = document.getElementById("q-strike-indicator");
    if (!ind) return;
    ind.style.display = appState.session && appState.session.strikeMode ? "block" : "none";
}

function updateToolsInPlace() {
    const sess = appState.session;
    if (!sess) return;
    const q = sess.queue[sess.index];

    const isFlagged = Boolean(sess.flagged && sess.flagged[sess.index]);
    const revBtn = document.getElementById("tool-review-btn");
    const revLbl = document.getElementById("tool-review-label");
    if (revBtn) revBtn.classList.toggle("is-flagged", isFlagged);
    if (revLbl) revLbl.textContent = isFlagged ? "Marked for review" : "Mark for review";

    const isFav = Boolean(appState.store.bookmarked[q._qid]);
    document.getElementById("tool-fav-btn").classList.toggle("is-flagged", isFav);
    document.getElementById("tool-fav-label").textContent = isFav ? "Favorited" : "Favorite";

    const hasNote = Boolean(appState.store.notes[q._qid] && appState.store.notes[q._qid].text);
    document.getElementById("tool-note-btn").classList.toggle("is-accent", hasNote);
    document.getElementById("tool-note-label").textContent = hasNote ? "Note saved" : "Note";
}

function updateMapButtonInPlace(idx) {
    const sess = appState.session;
    if (!sess) return;
    const btn = document.querySelector(`#qmap-grid .qmap-btn[data-qidx="${idx}"]`);
    if (btn) {
        const q = sess.queue[idx];
        const ans = sess.answers[idx];
        btn.className = "qmap-btn tabular";
        if (idx === sess.index) btn.classList.add("is-current");
        if (ans !== null) {
            if (sess.settings.mode === "learning") {
                btn.classList.add(ans === q.correctIndex ? "is-correct" : "is-wrong");
            } else {
                btn.classList.add("is-answered");
            }
        } else if (sess.skipped && sess.skipped[idx]) {
            btn.classList.add("is-skipped");
        }
        if (sess.flagged && sess.flagged[idx]) btn.classList.add("is-flagged");
    }
    renderQuestionProgressTrack();
}

function updateOptionStatesInPlace(animateNew = false) {
    const sess = appState.session;
    if (!sess) return;
    const q = sess.queue[sess.index];
    const chosen = sess.answers[sess.index];
    const isLearning = sess.settings.mode === "learning";
    const revealed = isLearning && chosen !== null;

    document.querySelectorAll("#q-options-list .option-btn").forEach((btn) => {
        const idx = parseInt(btn.dataset.index, 10);
        btn.classList.remove("is-selected", "is-correct", "is-wrong", "is-just-answered", "is-just-wrong");
        btn.disabled = revealed;
        const fb = btn.querySelector(".option-feedback");
        if (fb) fb.innerHTML = "";
        if (revealed) {
            if (idx === q.correctIndex) {
                btn.classList.add("is-correct");
                if (animateNew) btn.classList.add("is-just-answered");
                if (fb) fb.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24"><path class="opt-check-path" d="M5 13l4 4L19 7"></path></svg><span class="option-feedback-label">Correct</span>`;
            } else if (idx === chosen) {
                btn.classList.add("is-wrong");
                if (animateNew) {
                    void btn.offsetWidth;
                    btn.classList.add("is-just-wrong");
                }
                if (fb) fb.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"></path></svg><span class="option-feedback-label">Wrong</span>`;
            }
        } else if (!isLearning && chosen === idx) {
            btn.classList.add("is-selected");
        }
    });

    if (animateNew && revealed) {
        const liveEl = document.getElementById("q-answer-live");
        if (liveEl) {
            if (chosen === q.correctIndex) {
                liveEl.textContent = "Correct";
            } else {
                const keyLetter = OPTION_LETTERS[q.correctIndex] || String(q.correctIndex + 1);
                liveEl.textContent = `Wrong. Correct answer is ${keyLetter}`;
            }
        }
    }

    const expBlock = document.getElementById("q-explanation-block");
    const expText = document.getElementById("q-explanation-text");
    const cleanExp = (q.explanation || "").trim();
    if (revealed && cleanExp) {
        renderFormattedExplanation(expText, cleanExp);
        expBlock.classList.add("is-visible");
    } else {
        expText.innerHTML = "";
        expBlock.classList.remove("is-visible");
    }
    updateMapButtonInPlace(sess.index);
}

const EXP_SECTION_LABEL_RE = /(Pathophysiology:|Clinical Significance:|Clinical Features:|Clinical Pearls?:|Diagnosis:|Differential Diagnosis:|Management:|Pharmacology:|Mechanism of Action:|Mechanism:|Epidemiology:|Treatment:|Treat:|Anatomy:|Physiology:|Pathogenesis:|Etiology:|Complications:|Presentation:|Investigations:|Workup:|Imaging:|Risk [Ff]actors:|Prognosis:|Prevention:|Key [Pp]oints:|Key [Cc]linical [Pp]oints:|Key [Ff]eatures include:|Key [Cc]haracteristics include:|Why [Oo]ther[^:]{0,24}:|Note:|On [Ee]xamination:|On [Ee]xam:)/g;

function renderFormattedExplanation(container, rawText) {
    if (!container) return;
    container.innerHTML = "";
    const normalized = String(rawText || "").replace(/\r\n/g, "\n").trim();
    if (!normalized) return;

    container.setAttribute("dir", hasArabic(normalized) ? "rtl" : "ltr");

    // Break before known clinical/medical section labels when preceded by text on the same line
    const withBreaks = normalized
        .replace(EXP_SECTION_LABEL_RE, "\n\n$1")
        .replace(/^\n+/, "")
        .replace(/\n{3,}/g, "\n\n");

    const paragraphs = withBreaks.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    const leadingLabelRe = /^([A-Z][A-Za-z0-9 &\/-]{1,34}:)\s*(.*)$/;

    paragraphs.forEach((para) => {
        const pEl = document.createElement("p");
        pEl.className = "exp-para";
        pEl.setAttribute("dir", hasArabic(para) ? "rtl" : "ltr");
        const m = para.match(leadingLabelRe);
        if (m) {
            const strong = document.createElement("strong");
            strong.className = "exp-sec-label";
            strong.textContent = m[1];
            pEl.appendChild(strong);
            if (m[2]) {
                pEl.appendChild(document.createTextNode(" " + m[2]));
            }
        } else {
            pEl.textContent = para;
        }
        container.appendChild(pEl);
    });
}

function toggleStrikeOption(optIdx) {
    const sess = appState.session;
    if (!sess) return;
    const arr = sess.struck[sess.index] || [];
    const pos = arr.indexOf(optIdx);
    if (pos >= 0) arr.splice(pos, 1);
    else arr.push(optIdx);
    sess.struck[sess.index] = arr;
    const rows = document.querySelectorAll("#q-options-list .option-row");
    if (rows[optIdx]) rows[optIdx].classList.toggle("is-struck", pos < 0);
    saveActiveSessionDraft();
}

function handleOptionSelect(optIdx) {
    const sess = appState.session;
    if (!sess) return;
    if (sess.strikeMode) {
        toggleStrikeOption(optIdx);
        return;
    }

    const q = sess.queue[sess.index];
    const isLearning = sess.settings.mode === "learning";

    if (isLearning && sess.answers[sess.index] !== null) return;

    const wasUnanswered = sess.answers[sess.index] === null;
    sess.answers[sess.index] = optIdx;
    if (sess.skipped) sess.skipped[sess.index] = false;

    if (isLearning && wasUnanswered) {
        const isCorrect = optIdx === q.correctIndex;
        recordQuestionAnswerInStore(q._qid, q._moduleKey || sess.modKey, isCorrect, optIdx, q.o[optIdx] || "");
        recordDailySolved(1);
        cloud.scheduleSync(appState.store);
    }

    saveActiveSessionDraft();
    updateOptionStatesInPlace(isLearning && wasUnanswered);
    updateNavButtonsInPlace();

    if (isLearning && wasUnanswered) {
        const expBlock = document.getElementById("q-explanation-block");
        if (expBlock && expBlock.classList.contains("is-visible")) {
            const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            requestAnimationFrame(() => {
                expBlock.scrollIntoView({ behavior: prefersReduced ? "auto" : "smooth", block: "nearest" });
            });
        }
    }

    const isLastRegular = !sess.reviewSkippedMode && sess.index === sess.queue.length - 1;
    const isLastReview = sess.reviewSkippedMode && findNextPendingIndex(sess, sess.index) === -1;
    if ((isLastRegular || isLastReview) && (isLearning ? wasUnanswered : true)) {
        clearAutoFinishTimer();
        const delay = isLearning ? 450 : 120;
        appState.autoFinishTimer = setTimeout(() => {
            appState.autoFinishTimer = null;
            triggerEndOfQuizAfterAnswer();
        }, delay);
    }
}

function triggerEndOfQuizAfterAnswer() {
    const sess = appState.session;
    if (!sess) return;
    const { skipped, unanswered } = getPendingQuestionIndices(sess);
    if (skipped.length > 0 || unanswered.length > 0) {
        requestFinishSession();
    } else {
        finishActiveSession();
    }
}

function skipCurrentQuestion() {
    const sess = appState.session;
    if (!sess) return;
    if (sess.answers[sess.index] !== null) return;

    if (!Array.isArray(sess.skipped)) {
        sess.skipped = new Array(sess.queue.length).fill(false);
    }
    sess.skipped[sess.index] = true;
    saveActiveSessionDraft();
    updateMapButtonInPlace(sess.index);
    updateNavButtonsInPlace();

    if (sess.reviewSkippedMode) {
        const nextIdx = findNextPendingIndex(sess, sess.index);
        if (nextIdx >= 0) jumpToQuestion(nextIdx);
        else requestFinishSession();
    } else if (sess.index + 1 < sess.queue.length) {
        jumpToQuestion(sess.index + 1);
    } else {
        requestFinishSession();
    }
}

function jumpToQuestion(targetIndex) {
    clearAutoFinishTimer();
    const sess = appState.session;
    if (!sess || targetIndex < 0 || targetIndex >= sess.queue.length) return;
    sess.index = targetIndex;
    sess.strikeMode = false;
    if (sess.settings.timerType === "per_question") {
        sess.qTimeLeft = parseInt(sess.settings.timerValue, 10) || 60;
    }
    saveActiveSessionDraft();
    renderCurrentQuestion();
    window.scrollTo({ top: 0, behavior: "auto" });

    const fadeEl = document.getElementById("question-fade");
    if (fadeEl) {
        fadeEl.classList.remove("is-entering");
        void fadeEl.offsetWidth;
        fadeEl.classList.add("is-entering");
    }
}

function pauseActiveSession() {
    clearAutoFinishTimer();
    const sess = appState.session;
    if (!sess) return;
    stopSessionTimer();

    const snapshot = {
        ...sess,
        savedAt: Date.now()
    };
    delete snapshot.strikeMode;

    const existing = appState.store.pendingSessions || [];
    appState.store.pendingSessions = [snapshot, ...existing.filter((x) => x.id !== sess.id)].slice(0, 8);
    cloud.scheduleSync(appState.store);
    clearActiveSessionDraft();
    appState.session = null;
    navigateTo("home");
}

function finishActiveSession() {
    clearAutoFinishTimer();
    const sess = appState.session;
    if (!sess) return;
    stopSessionTimer();

    let correct = 0;
    let wrong = 0;
    let skipped = 0;
    let examAnswered = 0;

    if (!appState.store.wrongAnswers || typeof appState.store.wrongAnswers !== "object") {
        appState.store.wrongAnswers = {};
    }

    sess.queue.forEach((q, idx) => {
        const ans = sess.answers[idx];
        if (ans === null) {
            skipped++;
            return;
        }
        const isCorrect = ans === q.correctIndex;
        if (isCorrect) correct++;
        else wrong++;

        // Commit exam mode answers upon finish
        if (sess.settings.mode === "exam") {
            examAnswered++;
            recordQuestionAnswerInStore(q._qid, q._moduleKey || sess.modKey, isCorrect, ans, q.o[ans] || "");
        }
    });

    if (examAnswered > 0) {
        recordDailySolved(examAnswered);
    }

    const resultRecord = {
        id: sess.id,
        modKey: sess.modKey,
        modTitle: sess.modTitle,
        settings: { ...sess.settings },
        queue: sess.queue,
        answers: sess.answers,
        correct,
        wrong,
        skipped,
        durationSec: sess.elapsedSec || 0,
        finishedAt: Date.now()
    };

    appState.store.totalSeconds = (appState.store.totalSeconds || 0) + (sess.elapsedSec || 0);
    appState.store.history = [resultRecord, ...(appState.store.history || [])].slice(0, 40);
    appState.store.pendingSessions = (appState.store.pendingSessions || []).filter((x) => x.id !== sess.id);
    appState.storeVersion++;
    cloud.scheduleSync(appState.store);

    clearActiveSessionDraft();
    appState.session = null;
    closeFinishModal();
    openResultsScreen(resultRecord);
}

function getPendingQuestionIndices(sess) {
    const skipped = [];
    const unanswered = [];
    if (!sess) return { skipped, unanswered };
    sess.queue.forEach((_, idx) => {
        if (sess.answers[idx] !== null) return;
        if (sess.skipped && sess.skipped[idx]) skipped.push(idx);
        else unanswered.push(idx);
    });
    return { skipped, unanswered };
}

function findNextPendingIndex(sess, afterIndex) {
    if (!sess) return -1;
    const { skipped, unanswered } = getPendingQuestionIndices(sess);
    const nextSkipped = skipped.find((i) => i > afterIndex);
    if (nextSkipped !== undefined) return nextSkipped;
    if (skipped.length > 0) return -1;
    const nextUnanswered = unanswered.find((i) => i > afterIndex);
    return nextUnanswered !== undefined ? nextUnanswered : -1;
}

function requestFinishSession() {
    clearAutoFinishTimer();
    const sess = appState.session;
    if (!sess) return;
    const modal = document.getElementById("finish-confirm-modal");
    if (!modal) {
        finishActiveSession();
        return;
    }

    const total = sess.queue.length;
    const { skipped, unanswered } = getPendingQuestionIndices(sess);
    const skippedCount = skipped.length;
    const unansweredCount = unanswered.length;
    const pendingCount = skippedCount + unansweredCount;
    const flaggedCount = (sess.flagged || []).filter(Boolean).length;
    const answered = total - pendingCount;

    if (pendingCount === 0 && flaggedCount === 0) {
        finishActiveSession();
        return;
    }

    const titleEl = document.getElementById("finish-confirm-title");
    const summaryEl = document.getElementById("finish-confirm-summary");
    const reviewSkippedBtn = document.getElementById("finish-review-skipped-btn");
    const confirmBtn = document.getElementById("finish-confirm-btn");

    document.getElementById("finish-skipped-count").textContent = String(skippedCount);
    document.getElementById("finish-unanswered-count").textContent = String(unansweredCount);
    document.getElementById("finish-flagged-count").textContent = String(flaggedCount);

    const jumpBtn = document.getElementById("finish-jump-flagged-btn");
    if (jumpBtn) jumpBtn.style.display = flaggedCount > 0 ? "inline-flex" : "none";

    if (skippedCount > 0) {
        if (titleEl) titleEl.textContent = "Review skipped questions?";
        if (summaryEl) {
            summaryEl.textContent = `You have ${skippedCount} skipped question${skippedCount === 1 ? "" : "s"}${unansweredCount > 0 ? ` and ${unansweredCount} unanswered` : ""}. Go back to them?`;
        }
        if (reviewSkippedBtn) {
            reviewSkippedBtn.style.display = "inline-flex";
            reviewSkippedBtn.textContent = "Review skipped";
        }
        if (confirmBtn) {
            confirmBtn.textContent = "Finish anyway";
            confirmBtn.classList.remove("is-primary");
        }
        modal.hidden = false;
        if (reviewSkippedBtn) reviewSkippedBtn.focus();
    } else if (unansweredCount > 0) {
        if (titleEl) titleEl.textContent = "Unanswered questions left";
        if (summaryEl) {
            summaryEl.textContent = `You have ${unansweredCount} unanswered question${unansweredCount === 1 ? "" : "s"}. Go back to them?`;
        }
        if (reviewSkippedBtn) {
            reviewSkippedBtn.style.display = "inline-flex";
            reviewSkippedBtn.textContent = "Review unanswered";
        }
        if (confirmBtn) {
            confirmBtn.textContent = "Finish anyway";
            confirmBtn.classList.remove("is-primary");
        }
        modal.hidden = false;
        if (reviewSkippedBtn) reviewSkippedBtn.focus();
    } else {
        if (titleEl) titleEl.textContent = "Finish session?";
        if (summaryEl) {
            summaryEl.textContent = flaggedCount > 0
                ? `${answered} of ${total} answered. You have ${flaggedCount} flagged for review.`
                : `All ${total} questions answered.`;
        }
        if (reviewSkippedBtn) reviewSkippedBtn.style.display = "none";
        if (confirmBtn) {
            confirmBtn.textContent = "Finish session";
            confirmBtn.classList.add("is-primary");
        }
        modal.hidden = false;
        const focusTarget = flaggedCount > 0 ? document.getElementById("finish-cancel-btn") : confirmBtn;
        if (focusTarget) focusTarget.focus();
    }
}

function startReviewSkippedFlow() {
    const sess = appState.session;
    if (!sess) return;
    const { skipped, unanswered } = getPendingQuestionIndices(sess);
    const targets = skipped.length > 0 ? skipped : unanswered;
    closeFinishModal();
    if (!targets.length) return;
    sess.reviewSkippedMode = true;
    saveActiveSessionDraft();
    jumpToQuestion(targets[0]);
}

function closeFinishModal() {
    const modal = document.getElementById("finish-confirm-modal");
    if (modal) modal.hidden = true;
}

function openImageZoom(srcOverride = null) {
    const srcEl = document.getElementById("q-img");
    const modal = document.getElementById("img-zoom-modal");
    const zoomImg = document.getElementById("img-zoom-img");
    const targetSrc = typeof srcOverride === "string" && srcOverride
        ? srcOverride
        : (srcEl && srcEl.getAttribute("src") ? srcEl.src : "");
    if (!targetSrc || !modal || !zoomImg) return;
    zoomImg.src = targetSrc;
    zoomImg.classList.remove("is-zoomed");
    modal.hidden = false;
    const closeBtn = document.getElementById("img-zoom-close-btn");
    if (closeBtn) closeBtn.focus();
}

function closeImageZoom() {
    const modal = document.getElementById("img-zoom-modal");
    const zoomImg = document.getElementById("img-zoom-img");
    if (modal) modal.hidden = true;
    if (zoomImg) zoomImg.classList.remove("is-zoomed");
}

function handleNextAction() {
    const sess = appState.session;
    if (!sess) return;
    if (sess.reviewSkippedMode) {
        const nextIdx = findNextPendingIndex(sess, sess.index);
        if (nextIdx >= 0) {
            jumpToQuestion(nextIdx);
        } else {
            requestFinishSession();
        }
        return;
    }
    if (sess.index + 1 >= sess.queue.length) requestFinishSession();
    else jumpToQuestion(sess.index + 1);
}

/* ---------------- SCREEN 4: RESULTS + REVIEW ---------------- */

function renderResultsDonut(correct, wrong, skipped, total) {
    const wrap = document.getElementById("res-donut-wrap");
    if (!wrap) return;
    const safeTotal = Math.max(0, total || 0);
    const pct = safeTotal > 0 ? Math.round((correct / safeTotal) * 100) : 0;

    const radius = 48;
    const circumference = 2 * Math.PI * radius;
    const correctLen = safeTotal > 0 ? (correct / safeTotal) * circumference : 0;
    const wrongLen = safeTotal > 0 ? (wrong / safeTotal) * circumference : 0;
    const skippedLen = safeTotal > 0 ? (skipped / safeTotal) * circumference : 0;

    const svgCircles = [
        `<circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--track)" stroke-width="12"></circle>`
    ];
    if (correctLen > 0) {
        svgCircles.push(
            `<circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--correct)" stroke-width="12" stroke-dasharray="${correctLen.toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="0"></circle>`
        );
    }
    if (wrongLen > 0) {
        svgCircles.push(
            `<circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--wrong)" stroke-width="12" stroke-dasharray="${wrongLen.toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${(-correctLen).toFixed(2)}"></circle>`
        );
    }
    if (skippedLen > 0) {
        svgCircles.push(
            `<circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--skip)" stroke-width="12" stroke-dasharray="${skippedLen.toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${(-(correctLen + wrongLen)).toFixed(2)}"></circle>`
        );
    }

    wrap.innerHTML = `
        <svg class="res-donut-svg" viewBox="0 0 120 120" aria-hidden="true">
            ${svgCircles.join("")}
        </svg>
        <div class="res-donut-center">
            <span class="res-donut-pct tabular">${pct}%</span>
            <span class="res-donut-frac tabular">${correct} / ${safeTotal}</span>
        </div>
    `;
}

function openResultsScreen(record) {
    appState.results = record;
    appState.resultsFilter = "all";
    setView("view-results");

    document.getElementById("res-title").textContent = record.modTitle;
    const total = record.queue.length;
    const answered = record.correct + record.wrong;
    const acc = answered > 0 ? Math.round((record.correct / answered) * 100) : 0;
    document.getElementById("res-subtitle").textContent =
        `${record.settings.mode === "exam" ? "Exam mode" : "Learning mode"} · ${total} questions · ${formatDuration(record.durationSec)}`;

    renderResultsDonut(record.correct, record.wrong, record.skipped, total);

    const statsRow = document.getElementById("res-stats-row");
    statsRow.innerHTML = `
        <div class="stat-card"><div class="stat-label">Correct</div><div class="stat-value fig-correct">${record.correct}</div></div>
        <div class="stat-card"><div class="stat-label">Wrong</div><div class="stat-value fig-wrong">${record.wrong}</div></div>
        <div class="stat-card"><div class="stat-label">Skipped / Unanswered</div><div class="stat-value fig-skip">${record.skipped}</div></div>
        <div class="stat-card"><div class="stat-label">Answered accuracy</div><div class="stat-value">${acc}%</div></div>
    `;

    const retryBtn = document.getElementById("res-retry-mistakes-btn");
    retryBtn.style.display = record.wrong > 0 ? "inline-flex" : "none";

    document.querySelectorAll("#res-filter-tabs .filter-chip").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.rfilter === "all");
    });
    renderResultsReviewList();
}

function renderResultsReviewList() {
    const listEl = document.getElementById("res-review-list");
    const rec = appState.results;
    if (!listEl || !rec) return;
    listEl.innerHTML = "";

    const filter = appState.resultsFilter;
    let shownCount = 0;

    rec.queue.forEach((q, idx) => {
        const ans = rec.answers[idx];
        const status = ans === null ? "skipped" : (ans === q.correctIndex ? "correct" : "wrong");
        if (filter !== "all" && status !== filter) return;
        shownCount++;

        const card = document.createElement("div");
        const statusClass = status === "correct" ? "is-correct" : (status === "wrong" ? "is-wrong" : "is-skipped");
        card.className = `review-card ${statusClass}`;

        const meta = document.createElement("div");
        meta.className = "question-meta-row";
        meta.style.marginBottom = "8px";
        const statusLabel = status === "correct" ? "Correct" : (status === "wrong" ? "Wrong" : "Skipped / Unanswered");
        meta.innerHTML = `<span class="tabular">Question ${idx + 1}</span><span>${statusLabel}</span>`;

        const stem = document.createElement("div");
        stem.style.fontWeight = "600";
        stem.style.fontSize = "1.08rem";
        stem.style.lineHeight = "1.6";
        stem.style.marginBottom = "10px";
        stem.setAttribute("dir", hasArabic(q.q) ? "rtl" : "ltr");
        stem.textContent = q.q;

        card.appendChild(meta);
        card.appendChild(stem);

        const imgSrc = resolveMediaPath(q.img);
        if (imgSrc) {
            const media = document.createElement("div");
            media.className = "question-media";
            media.style.marginBottom = "10px";
            const img = document.createElement("img");
            img.src = imgSrc;
            img.alt = `Question ${idx + 1} figure`;
            img.loading = "lazy";
            media.appendChild(img);
            card.appendChild(media);
        }

        const ansLines = document.createElement("div");
        ansLines.style.fontSize = "0.9rem";
        ansLines.style.color = "var(--muted)";
        const yourTxt = ans !== null ? `${OPTION_LETTERS[ans]}. ${q.o[ans] || ""}` : "None (skipped / unanswered)";
        const keyTxt = `${OPTION_LETTERS[q.correctIndex]}. ${q.o[q.correctIndex] || ""}`;
        const yourColor = status === "wrong" ? "var(--wrong-text)" : (status === "correct" ? "var(--correct-text)" : "var(--skip-text)");
        ansLines.innerHTML = `<div>Your answer: <span style="color: ${yourColor}; font-weight: 600;">${escapeHtml(yourTxt)}</span></div><div>Correct answer: <span class="fig-correct" style="font-weight: 600;">${escapeHtml(keyTxt)}</span></div>`;

        card.appendChild(ansLines);

        const cleanRevExp = (q.explanation || "").trim();
        if (cleanRevExp) {
            const exp = document.createElement("div");
            exp.className = "review-explanation";
            renderFormattedExplanation(exp, cleanRevExp);
            card.appendChild(exp);
        }

        const savedNote = appState.store.notes[q._qid];
        if (savedNote && savedNote.text) {
            const noteDiv = document.createElement("div");
            noteDiv.style.marginTop = "8px";
            noteDiv.style.fontSize = "0.86rem";
            noteDiv.style.color = "var(--accent)";
            noteDiv.textContent = `Note: ${savedNote.text}`;
            card.appendChild(noteDiv);
        }

        listEl.appendChild(card);
    });

    if (shownCount === 0) {
        const empty = document.createElement("p");
        empty.className = "status-note";
        empty.textContent = filter === "wrong"
            ? "No wrong questions in this session."
            : (filter === "skipped" ? "No skipped questions in this session." : "No matching questions.");
        listEl.appendChild(empty);
    }
}

/* ---------------- SCREEN 5: HISTORY, FAVORITES, MISTAKES, STATS ---------------- */

function renderHistory() {
    const listEl = document.getElementById("history-list");
    const emptyEl = document.getElementById("history-empty");
    const hist = appState.store.history || [];
    listEl.innerHTML = "";

    if (!hist.length) {
        emptyEl.textContent = "No completed sessions yet.";
        return;
    }
    emptyEl.textContent = "";

    hist.forEach((h) => {
        const row = document.createElement("div");
        row.className = "desk-row-card";

        const left = document.createElement("div");
        const title = document.createElement("div");
        title.style.fontWeight = "600";
        title.textContent = h.modTitle || h.modKey;
        const meta = document.createElement("div");
        meta.className = "status-note tabular";
        meta.style.marginTop = "2px";
        const dStr = new Date(h.finishedAt).toLocaleDateString();
        meta.textContent = `${dStr} · ${h.settings.mode === "exam" ? "Exam" : "Learning"} · ${h.correct} correct, ${h.wrong} wrong, ${h.skipped} skipped · ${formatDuration(h.durationSec)}`;
        left.appendChild(title);
        left.appendChild(meta);

        const right = document.createElement("button");
        right.type = "button";
        right.className = "text-link is-accent";
        right.textContent = "Review";
        right.addEventListener("click", () => openResultsScreen(h));

        row.appendChild(left);
        row.appendChild(right);
        listEl.appendChild(row);
    });
}

function populateFavoritesSubjectFilter() {
    const sel = document.getElementById("fav-subject-filter");
    if (!sel) return;
    const current = sel.value || "all";
    sel.innerHTML = `<option value="all">All subjects</option>`;
    YEAR5_MODULES.forEach((m) => {
        const opt = document.createElement("option");
        opt.value = m.key;
        opt.textContent = `${m.title} (${CATEGORY_LABELS[m.category]})`;
        sel.appendChild(opt);
    });
    sel.value = current;
}

function getAllSavedQuestionEntries() {
    const map = new Map();
    const bms = appState.store.bookmarked || {};
    const notes = appState.store.notes || {};

    for (const [qid, val] of Object.entries(bms)) {
        if (!val) continue;
        map.set(qid, {
            qid,
            fav: true,
            note: notes[qid] ? notes[qid].text : "",
            snapshot: typeof val === "object" ? val : null
        });
    }
    for (const [qid, nVal] of Object.entries(notes)) {
        if (!nVal || !nVal.text) continue;
        const existing = map.get(qid) || { qid, fav: false, note: nVal.text, snapshot: nVal };
        existing.note = nVal.text;
        if (!existing.snapshot) existing.snapshot = nVal;
        map.set(qid, existing);
    }
    return Array.from(map.values());
}

function findQuestionByIdFallback(qid, modKeyHint) {
    const searchMods = modKeyHint
        ? YEAR5_MODULES.filter((m) => m.key === modKeyHint)
        : YEAR5_MODULES;
    for (const m of searchMods) {
        const tree = appState.modulesCache[m.key];
        if (!tree) continue;
        const all = extractQuestions(tree);
        for (const q of all) {
            if (getQuestionId(q, m.key) === qid) {
                return { ...q, _qid: qid, _moduleKey: m.key };
            }
        }
    }
    return null;
}

function renderFavorites() {
    const listEl = document.getElementById("favorites-list");
    const emptyEl = document.getElementById("favorites-empty");
    const term = (document.getElementById("fav-search-input").value || "").trim().toLowerCase();
    const subj = document.getElementById("fav-subject-filter").value || "all";

    listEl.innerHTML = "";
    const entries = getAllSavedQuestionEntries().filter((entry) => {
        const snap = entry.snapshot || findQuestionByIdFallback(entry.qid);
        if (!snap) return false;
        entry.resolved = snap;
        const modKey = snap.moduleKey || snap._moduleKey || "";
        if (subj !== "all" && modKey !== subj) return false;
        if (term) {
            const hay = `${snap.q || ""} ${entry.note || ""}`.toLowerCase();
            if (!hay.includes(term)) return false;
        }
        return true;
    });

    if (!entries.length) {
        emptyEl.textContent = "No favorited questions or notes found.";
        return;
    }
    emptyEl.textContent = "";

    entries.forEach((entry) => {
        const q = entry.resolved;
        const card = document.createElement("div");
        card.className = "review-card";

        const head = document.createElement("div");
        head.className = "question-meta-row";
        head.innerHTML = `<span>${escapeHtml(q.moduleKey || q._moduleKey || "")}</span><span>${entry.fav ? "Favorited" : "Note"}</span>`;

        const stem = document.createElement("div");
        stem.style.fontWeight = "600";
        stem.style.fontSize = "1.06rem";
        stem.style.marginBottom = "10px";
        stem.setAttribute("dir", hasArabic(q.q) ? "rtl" : "ltr");
        stem.textContent = q.q || "";

        card.appendChild(head);
        card.appendChild(stem);

        if (entry.note) {
            const noteP = document.createElement("div");
            noteP.style.fontSize = "0.9rem";
            noteP.style.color = "var(--accent)";
            noteP.style.marginBottom = "10px";
            noteP.textContent = `Note: ${entry.note}`;
            card.appendChild(noteP);
        }

        const actions = document.createElement("div");
        actions.style.display = "flex";
        actions.style.gap = "16px";
        if (entry.fav) {
            const rmFav = document.createElement("button");
            rmFav.type = "button";
            rmFav.className = "text-link";
            rmFav.textContent = "Remove favorite";
            rmFav.addEventListener("click", () => {
                delete appState.store.bookmarked[entry.qid];
                cloud.scheduleSync(appState.store);
                renderFavorites();
            });
            actions.appendChild(rmFav);
        }
        if (entry.note) {
            const rmNote = document.createElement("button");
            rmNote.type = "button";
            rmNote.className = "text-link";
            rmNote.textContent = "Delete note";
            rmNote.addEventListener("click", () => {
                delete appState.store.notes[entry.qid];
                cloud.scheduleSync(appState.store);
                renderFavorites();
            });
            actions.appendChild(rmNote);
        }
        card.appendChild(actions);
        listEl.appendChild(card);
    });
}

const MISTAKE_CATEGORY_ORDER = ["rounds", "ends", "finals"];

function collectMistakesBySubject() {
    const bySubject = new Map();
    const subjectOrder = [];

    YEAR5_MODULES.forEach((mod) => {
        const tree = appState.modulesCache[mod.key];
        if (!tree) return;
        const sid = mod.subjectKey || mod.title;
        const qs = extractQuestions(tree);
        for (const q of qs) {
            const qid = getQuestionId(q, mod.key);
            if (appState.store.answered[qid] !== "wrong") continue;
            if (!bySubject.has(sid)) {
                bySubject.set(sid, {
                    subjectId: sid,
                    title: mod.title,
                    items: [],
                    byCat: { rounds: [], ends: [], finals: [] }
                });
                subjectOrder.push(sid);
            }
            const grp = bySubject.get(sid);
            const item = { qid, mod, category: mod.category, raw: q };
            grp.items.push(item);
            if (!grp.byCat[mod.category]) grp.byCat[mod.category] = [];
            grp.byCat[mod.category].push(item);
        }
    });

    return { bySubject, subjectOrder };
}

function openMistakeSubject(subjectId, category = "all") {
    appState.mistakesSubject = subjectId;
    appState.mistakesCategory = category || "all";
    renderMistakes();
    window.scrollTo({ top: 0, behavior: "auto" });
}

function getShortModuleLabel(mod) {
    const shortMap = {
        "Anesthesia & Critical Care": "Anesthesia",
        "Obstetrics & Gynecology": "OBGYN",
        "Orthopedic Surgery": "Orthopedics",
        "Toxicology & Emergency Medicine": "Toxicology"
    };
    const base = shortMap[mod.title] || mod.title;
    return `${base}, ${CATEGORY_LABELS[mod.category] || mod.category}`;
}

function practiceSubjectMistakes(group) {
    if (!requireAuthFor({ type: "mistakes_practice", subjectId: group?.subjectId || null })) return;
    if (!group || !group.items.length) return;
    const queue = orderQuestions(
        group.items.map((it) => ({
            ...it.raw,
            _qid: it.qid,
            _moduleKey: it.mod.key,
            _chapter: it.raw._chapter || ""
        })),
        "hardest"
    ).map((q) => prepareQuestionForSession(q, false));

    if (!queue.length) return;
    const primaryMod = group.items[0].mod;
    const settings = {
        source: "mistakes",
        countType: String(queue.length),
        customCount: queue.length,
        order: "hardest",
        mode: "learning",
        timerType: "off",
        timerValue: 60,
        shuffleOptions: false
    };

    appState.session = normalizeSessionState({
        id: `sess_${Date.now()}`,
        modKey: primaryMod.key,
        modTitle: `${group.title} · Mistakes`,
        settings,
        queue,
        answers: new Array(queue.length).fill(null),
        struck: queue.map(() => []),
        flagged: new Array(queue.length).fill(false),
        skipped: new Array(queue.length).fill(false),
        index: 0,
        elapsedSec: 0,
        qTimeLeft: 0,
        sessionTimeLeft: 0,
        reviewSkippedMode: false,
        strikeMode: false
    });
    saveActiveSessionDraft();
    openQuestionScreen();
}

function buildMistakeQuestionCard({ qid, mod, raw }, onLiveUpdate) {
    const card = document.createElement("article");
    card.className = "question-card mistake-q-card";

    const metaRow = document.createElement("div");
    metaRow.className = "question-meta-row";
    const chapSpan = document.createElement("span");
    chapSpan.textContent = raw._chapter || "";

    const badgesGroup = document.createElement("div");
    badgesGroup.className = "mistake-badges-group";

    const fixedBadge = document.createElement("span");
    fixedBadge.className = "mistake-fixed-badge";
    fixedBadge.style.display = "none";
    fixedBadge.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"></path></svg><span>Fixed</span>`;

    const examBadge = document.createElement("span");
    examBadge.className = "mistake-exam-badge";
    examBadge.textContent = getShortModuleLabel(mod);

    badgesGroup.appendChild(fixedBadge);
    badgesGroup.appendChild(examBadge);
    metaRow.appendChild(chapSpan);
    metaRow.appendChild(badgesGroup);
    card.appendChild(metaRow);

    const stem = document.createElement("h3");
    stem.className = "question-stem";
    stem.setAttribute("dir", hasArabic(raw.q) ? "rtl" : "ltr");
    stem.textContent = raw.q || "";
    card.appendChild(stem);

    const imgSrc = resolveMediaPath(raw.img);
    if (imgSrc) {
        const media = document.createElement("div");
        media.className = "question-media";
        const img = document.createElement("img");
        img.src = imgSrc;
        img.alt = "Question figure";
        img.loading = "lazy";
        img.tabIndex = 0;
        img.setAttribute("role", "button");
        img.setAttribute("aria-label", "Zoom question image");
        img.addEventListener("click", () => openImageZoom(img.src));
        img.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openImageZoom(img.src);
            }
        });
        const hint = document.createElement("span");
        hint.className = "q-media-hint";
        hint.textContent = "Tap image to zoom";
        media.appendChild(img);
        media.appendChild(hint);
        card.appendChild(media);
    }

    const opts = Array.isArray(raw.o) ? raw.o : [];
    const correctIdx = getQuestionCorrectIndex(raw);

    const optsList = document.createElement("ul");
    optsList.className = "options-list";
    const optionButtons = [];

    const cleanExp = (raw.explanation || raw.exp || raw.e || "").trim();
    let expBlock = null;
    if (cleanExp) {
        expBlock = document.createElement("div");
        expBlock.className = "explanation-block";
        const expLbl = document.createElement("span");
        expLbl.className = "explanation-label";
        expLbl.textContent = "Explanation";
        const expBody = document.createElement("div");
        expBody.className = "explanation-body";
        renderFormattedExplanation(expBody, cleanExp);
        expBlock.appendChild(expLbl);
        expBlock.appendChild(expBody);
    }

    const actionsRow = document.createElement("div");
    actionsRow.className = "mistake-card-actions";
    actionsRow.style.display = "none";

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "flat-btn mistake-retry-btn";
    retryBtn.textContent = "Try again";
    actionsRow.appendChild(retryBtn);

    let cardLocked = false;

    function resetCardToUnanswered() {
        cardLocked = false;
        optionButtons.forEach((btn) => {
            btn.disabled = false;
            btn.classList.remove("is-static", "is-correct", "is-wrong", "is-just-answered", "is-just-wrong");
            const fb = btn.querySelector(".option-feedback");
            if (fb) fb.innerHTML = "";
        });
        if (expBlock) expBlock.classList.remove("is-visible");
        fixedBadge.style.display = "none";
        actionsRow.style.display = "none";
    }

    retryBtn.addEventListener("click", resetCardToUnanswered);

    function handleMistakeOptionClick(chosenIdx) {
        if (!requireAuthFor({ type: "nav", navKey: "mistakes" })) return;
        if (cardLocked) return;
        cardLocked = true;
        const isCorrect = chosenIdx === correctIdx;

        optionButtons.forEach((btn, idx) => {
            btn.disabled = true;
            btn.classList.add("is-static");
            const fb = btn.querySelector(".option-feedback");
            if (idx === correctIdx) {
                btn.classList.add("is-correct", "is-just-answered");
                if (fb) fb.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24"><path class="opt-check-path" d="M5 13l4 4L19 7"></path></svg><span class="option-feedback-label">Correct</span>`;
            } else if (idx === chosenIdx) {
                btn.classList.add("is-wrong", "is-just-wrong");
                if (fb) fb.innerHTML = `<svg class="q-icon" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"></path></svg><span class="option-feedback-label">Your answer</span>`;
            }
        });

        if (expBlock) expBlock.classList.add("is-visible");
        actionsRow.style.display = "flex";
        fixedBadge.style.display = isCorrect ? "inline-flex" : "none";

        recordQuestionAnswerInStore(qid, mod.key, isCorrect, chosenIdx, opts[chosenIdx] || "");
        recordDailySolved(1);
        cloud.scheduleSync(appState.store);

        if (onLiveUpdate) onLiveUpdate();
    }

    opts.forEach((optText, idx) => {
        const li = document.createElement("li");
        li.className = "option-row";

        const optBtn = document.createElement("button");
        optBtn.type = "button";
        optBtn.className = "option-btn";
        optBtn.setAttribute("dir", hasArabic(optText) ? "rtl" : "ltr");
        optBtn.addEventListener("click", () => handleMistakeOptionClick(idx));

        const letter = document.createElement("span");
        letter.className = "option-letter";
        letter.textContent = OPTION_LETTERS[idx] || String(idx + 1);

        const textSpan = document.createElement("span");
        textSpan.className = "option-text";
        textSpan.textContent = optText;

        const fb = document.createElement("span");
        fb.className = "option-feedback";

        optBtn.appendChild(letter);
        optBtn.appendChild(textSpan);
        optBtn.appendChild(fb);
        li.appendChild(optBtn);
        optsList.appendChild(li);
        optionButtons.push(optBtn);
    });
    card.appendChild(optsList);

    if (expBlock) card.appendChild(expBlock);
    card.appendChild(actionsRow);

    return card;
}

function renderMistakesSubjectsGrid(bySubject, subjectOrder) {
    const gridEl = document.getElementById("mistakes-subjects-grid");
    const summarySub = document.getElementById("mistakes-summary-sub");
    if (!gridEl) return;

    const totalWrong = subjectOrder.reduce((sum, sid) => sum + bySubject.get(sid).items.length, 0);
    if (summarySub) {
        summarySub.textContent = `${totalWrong} wrong ${totalWrong === 1 ? "question" : "questions"} across ${subjectOrder.length} ${subjectOrder.length === 1 ? "subject" : "subjects"}`;
    }

    gridEl.innerHTML = "";
    subjectOrder.forEach((sid) => {
        const grp = bySubject.get(sid);
        const card = document.createElement("article");
        card.className = "module-card";

        card.appendChild(createSubjectCoverButton({
            title: grp.title,
            subjectId: grp.subjectId,
            ariaLabel: `Review ${grp.title} mistakes`,
            onClick: () => openMistakeSubject(grp.subjectId, "all")
        }));

        const body = document.createElement("div");
        body.className = "module-card-body";

        const titleBtn = document.createElement("button");
        titleBtn.type = "button";
        titleBtn.className = "module-card-title-btn";
        titleBtn.addEventListener("click", () => openMistakeSubject(grp.subjectId, "all"));

        const titleEl = document.createElement("h2");
        titleEl.className = "module-card-title";
        titleEl.textContent = grp.title;
        titleBtn.appendChild(titleEl);

        const meta = document.createElement("div");
        meta.className = "module-card-meta tabular fig-wrong";
        meta.textContent = `${grp.items.length} wrong ${grp.items.length === 1 ? "question" : "questions"}`;

        const chipsRow = document.createElement("div");
        chipsRow.className = "module-chips-row mistakes-chips-row";

        MISTAKE_CATEGORY_ORDER.forEach((cat) => {
            const catItems = grp.byCat[cat] || [];
            if (!catItems.length) return;
            const label = CATEGORY_LABELS[cat] || cat;
            const chipBtn = document.createElement("button");
            chipBtn.type = "button";
            chipBtn.className = "module-chip mistakes-cat-chip tabular";
            chipBtn.textContent = `${label} · ${catItems.length}`;
            chipBtn.setAttribute("aria-label", `${grp.title} ${label}: ${catItems.length} mistakes`);
            chipBtn.addEventListener("click", () => openMistakeSubject(grp.subjectId, cat));
            chipsRow.appendChild(chipBtn);
        });

        body.appendChild(titleBtn);
        body.appendChild(meta);
        body.appendChild(chipsRow);
        card.appendChild(body);
        gridEl.appendChild(card);
    });
}

function updateMistakesDetailHeaderAndGrid(subjectId, fallbackTitle) {
    const { bySubject, subjectOrder } = collectMistakesBySubject();
    renderMistakesSubjectsGrid(bySubject, subjectOrder);

    const grp = bySubject.get(subjectId) || {
        subjectId,
        title: fallbackTitle,
        items: [],
        byCat: { rounds: [], ends: [], finals: [] }
    };
    const activeCat = appState.mistakesCategory || "all";

    const metaEl = document.getElementById("mistakes-detail-meta");
    const practiceBtn = document.getElementById("mistakes-practice-btn");
    const tabsEl = document.getElementById("mistakes-cat-tabs");

    if (tabsEl) {
        tabsEl.querySelectorAll("[data-mcat]").forEach((btn) => {
            const cat = btn.dataset.mcat;
            const count = cat === "all" ? grp.items.length : (grp.byCat[cat] || []).length;
            const baseLabel = cat === "all" ? "All" : (CATEGORY_LABELS[cat] || cat);
            btn.textContent = `${baseLabel} (${count})`;
            btn.classList.toggle("is-active", cat === activeCat);
        });
    }

    const visibleItems = activeCat === "all" ? grp.items : (grp.byCat[activeCat] || []);
    if (metaEl) {
        const catSuffix = activeCat === "all" ? "" : ` in ${CATEGORY_LABELS[activeCat] || activeCat}`;
        metaEl.textContent = `${visibleItems.length} wrong ${visibleItems.length === 1 ? "question" : "questions"}${catSuffix}`;
    }

    if (practiceBtn) {
        practiceBtn.disabled = visibleItems.length === 0;
        practiceBtn.onclick = () => {
            const suffix = activeCat === "all" ? "" : ` (${CATEGORY_LABELS[activeCat] || activeCat})`;
            practiceSubjectMistakes({
                ...grp,
                title: `${grp.title}${suffix}`,
                items: visibleItems
            });
        };
    }

    return { grp, visibleItems };
}

function renderMistakes() {
    const gridScreen = document.getElementById("mistakes-grid-screen");
    const detailScreen = document.getElementById("mistakes-detail-screen");
    const emptyState = document.getElementById("mistakes-empty-state");
    const loadingNote = document.getElementById("mistakes-loading-note");
    const gridEl = document.getElementById("mistakes-subjects-grid");
    if (!gridScreen || !detailScreen || !emptyState || !gridEl) return;

    const { bySubject, subjectOrder } = collectMistakesBySubject();

    gridScreen.style.display = "none";
    detailScreen.style.display = "none";
    emptyState.style.display = "none";
    if (loadingNote) loadingNote.style.display = "none";

    const hasAnyWrongInStore = Object.values(appState.store.answered || {}).includes("wrong");
    if (!hasAnyWrongInStore) {
        appState.mistakesSubject = null;
        emptyState.style.display = "flex";
        return;
    }

    if (!appState.modulesPreloaded && subjectOrder.length === 0) {
        if (loadingNote) {
            loadingNote.textContent = "Loading mistakes...";
            loadingNote.style.display = "block";
        }
        return;
    }

    if (subjectOrder.length === 0) {
        appState.mistakesSubject = null;
        emptyState.style.display = "flex";
        return;
    }

    if (appState.mistakesSubject && !bySubject.has(appState.mistakesSubject)) {
        appState.mistakesSubject = null;
        appState.mistakesCategory = "all";
    }

    if (!appState.mistakesSubject) {
        gridScreen.style.display = "block";
        renderMistakesSubjectsGrid(bySubject, subjectOrder);
        return;
    }

    // Subject detail view
    detailScreen.style.display = "block";
    const subjectGrp = bySubject.get(appState.mistakesSubject);
    const activeCat = appState.mistakesCategory || "all";

    const titleEl = document.getElementById("mistakes-detail-title");
    const detailListEl = document.getElementById("mistakes-detail-list");
    const detailEmptyEl = document.getElementById("mistakes-detail-empty");

    if (titleEl) titleEl.textContent = subjectGrp.title;

    const { visibleItems } = updateMistakesDetailHeaderAndGrid(subjectGrp.subjectId, subjectGrp.title);

    if (detailListEl) {
        detailListEl.innerHTML = "";
        visibleItems.forEach((item) => {
            detailListEl.appendChild(
                buildMistakeQuestionCard(item, () => {
                    updateMistakesDetailHeaderAndGrid(subjectGrp.subjectId, subjectGrp.title);
                })
            );
        });
    }

    if (detailEmptyEl) {
        if (visibleItems.length === 0) {
            detailEmptyEl.textContent = `No mistakes in ${CATEGORY_LABELS[activeCat] || activeCat} for ${subjectGrp.title}.`;
            detailEmptyEl.style.display = "block";
        } else {
            detailEmptyEl.textContent = "";
            detailEmptyEl.style.display = "none";
        }
    }
}

const parsedModuleLessonsCache = new WeakMap();
const statsSnapshotCache = { sig: "", data: null };

function getAccuracyTier(acc) {
    if (acc === null || acc === undefined) return "is-none";
    if (acc >= 70) return "is-high";
    if (acc >= 50) return "is-mid";
    return "is-low";
}

function formatHoursMinutes(totalSec) {
    const totalMin = Math.floor(Math.max(0, Number(totalSec) || 0) / 60);
    const h = Math.floor(totalMin / 60);
    const m = String(totalMin % 60).padStart(2, "0");
    return `${h}:${m}`;
}

function formatShortDateLabel(dateKey) {
    const parts = String(dateKey || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return String(dateKey || "");
    const dt = new Date(parts[0], parts[1] - 1, parts[2]);
    return dt.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function getParsedModuleLessons(mod) {
    const tree = appState.modulesCache[mod.key];
    if (!tree) return [];
    const cached = parsedModuleLessonsCache.get(tree);
    if (cached) return cached;

    const items = [];
    const chapterKeys = Object.keys(tree).sort();
    for (const ck of chapterKeys) {
        const val = tree[ck];
        const cleanChap = ck.replace(/^\d+\.\s*/, "");
        if (val && typeof val === "object" && !Array.isArray(val)) {
            const subKeys = Object.keys(val).sort();
            for (const sk of subKeys) {
                const cleanSub = sk.replace(/^\d+\.\s*/, "");
                items.push({
                    lessonId: `${ck}___${sk}`,
                    lessonLabel: cleanSub,
                    chapterLabel: `${cleanChap} / ${cleanSub}`,
                    node: val[sk]
                });
            }
        } else {
            items.push({
                lessonId: ck,
                lessonLabel: cleanChap,
                chapterLabel: cleanChap,
                node: val
            });
        }
    }

    const parsed = items
        .map((it) => {
            const qs = extractQuestions(it.node, it.chapterLabel);
            const qids = qs.map((q) => getQuestionId(q, mod.key));
            return {
                lessonId: it.lessonId,
                lessonLabel: it.lessonLabel,
                chapterLabel: it.chapterLabel,
                node: it.node,
                total: qs.length,
                qids
            };
        })
        .filter((it) => it.total > 0);

    parsedModuleLessonsCache.set(tree, parsed);
    return parsed;
}

function computeBestStreakAndMaxDay(dateCountsMap) {
    const activeKeys = [];
    let maxDailySolved = 0;
    for (const [dk, cnt] of dateCountsMap.entries()) {
        if (cnt > 0) {
            activeKeys.push(dk);
            if (cnt > maxDailySolved) maxDailySolved = cnt;
        }
    }
    if (!activeKeys.length) return { bestStreak: 0, maxDailySolved: 0 };
    activeKeys.sort();

    let bestStreak = 1;
    let cur = 1;
    for (let i = 1; i < activeKeys.length; i++) {
        if (activeKeys[i] === shiftLocalDateKey(activeKeys[i - 1], 1)) {
            cur++;
            if (cur > bestStreak) bestStreak = cur;
        } else {
            cur = 1;
        }
    }
    return { bestStreak, maxDailySolved };
}

function computeStatsSnapshot(range) {
    const s = appState.store;
    const todayKey = getLocalDateKey();
    const history = Array.isArray(s.history) ? s.history : [];
    const answered = s.answered || {};
    const attemptCounts = s.attemptCounts || {};
    const dailyLog = s.dailyLog || {};
    const modulesLoadedCount = Object.keys(appState.modulesCache).length;

    const sig = [
        appState.storeVersion,
        range,
        todayKey,
        history.length,
        history[0]?.id || "",
        history[0]?.finishedAt || 0,
        Object.keys(answered).length,
        Object.keys(dailyLog).length,
        Number(dailyLog[todayKey]) || 0,
        Number(s.totalSeconds) || 0,
        Number(s.dailyGoal) || 30,
        modulesLoadedCount
    ].join("|");

    if (statsSnapshotCache.sig === sig && statsSnapshotCache.data) {
        return statsSnapshotCache.data;
    }

    let globalSolved = 0;
    let globalCorrect = 0;
    let globalWrong = 0;
    for (const val of Object.values(answered)) {
        if (val === "correct") {
            globalSolved++;
            globalCorrect++;
        } else if (val === "wrong") {
            globalSolved++;
            globalWrong++;
        }
    }

    const start7 = shiftLocalDateKey(todayKey, -6);
    const start30 = shiftLocalDateKey(todayKey, -29);
    const dayActivity = new Map();
    const hist7 = { correct: 0, wrong: 0, sec: 0 };
    const hist30 = { correct: 0, wrong: 0, sec: 0 };
    const histAll = { correct: 0, wrong: 0, sec: 0 };

    for (const h of history) {
        if (!h) continue;
        const c = Number(h.correct) || 0;
        const w = Number(h.wrong) || 0;
        const sec = Number(h.durationSec) || 0;
        histAll.correct += c;
        histAll.wrong += w;
        histAll.sec += sec;

        const ts = Number(h.finishedAt) || 0;
        if (!ts) continue;
        const dk = getLocalDateKey(new Date(ts));
        let entry = dayActivity.get(dk);
        if (!entry) {
            entry = { correct: 0, wrong: 0 };
            dayActivity.set(dk, entry);
        }
        entry.correct += c;
        entry.wrong += w;

        if (dk >= start30 && dk <= todayKey) {
            hist30.correct += c;
            hist30.wrong += w;
            hist30.sec += sec;
            if (dk >= start7) {
                hist7.correct += c;
                hist7.wrong += w;
                hist7.sec += sec;
            }
        }
    }

    const dateCountsMap = new Map();
    for (const [dk, cnt] of Object.entries(dailyLog)) {
        const n = Number(cnt) || 0;
        if (n > 0) dateCountsMap.set(dk, n);
    }
    for (const [dk, entry] of dayActivity.entries()) {
        const total = entry.correct + entry.wrong;
        if (total > (dateCountsMap.get(dk) || 0)) {
            dateCountsMap.set(dk, total);
        }
    }

    const todaySolved = dateCountsMap.get(todayKey) || 0;
    let streakCursor = todaySolved > 0 ? todayKey : shiftLocalDateKey(todayKey, -1);
    let currentStreak = 0;
    while (streakCursor && (dateCountsMap.get(streakCursor) || 0) > 0 && currentStreak < 3650) {
        currentStreak++;
        streakCursor = shiftLocalDateKey(streakCursor, -1);
    }

    const { bestStreak, maxDailySolved } = computeBestStreakAndMaxDay(dateCountsMap);
    const goal = Math.max(1, parseInt(s.dailyGoal, 10) || 30);

    const histAllSolved = histAll.correct + histAll.wrong;
    const allTimeSolved = globalSolved >= histAllSolved ? globalSolved : histAllSolved;
    const allTimeCorrect = globalSolved >= histAllSolved ? globalCorrect : histAll.correct;
    const allTimeWrong = globalSolved >= histAllSolved ? globalWrong : histAll.wrong;
    const allTimeAcc = allTimeSolved > 0 ? Math.round((allTimeCorrect / allTimeSolved) * 100) : null;
    const allTimeSeconds = Math.max(Number(s.totalSeconds) || 0, histAll.sec);

    let kpi;
    if (range === "7d") {
        const solved = hist7.correct + hist7.wrong;
        kpi = {
            solved,
            correct: hist7.correct,
            wrong: hist7.wrong,
            accuracy: solved > 0 ? Math.round((hist7.correct / solved) * 100) : null,
            seconds: hist7.sec,
            periodLabel: "Last 7 days"
        };
    } else if (range === "30d") {
        const solved = hist30.correct + hist30.wrong;
        kpi = {
            solved,
            correct: hist30.correct,
            wrong: hist30.wrong,
            accuracy: solved > 0 ? Math.round((hist30.correct / solved) * 100) : null,
            seconds: hist30.sec,
            periodLabel: "Last 30 days"
        };
    } else {
        kpi = {
            solved: allTimeSolved,
            correct: allTimeCorrect,
            wrong: allTimeWrong,
            accuracy: allTimeAcc,
            seconds: allTimeSeconds,
            periodLabel: "All time"
        };
    }

    const chartDayCount = range === "7d" ? 14 : 30;
    const chartDays = [];
    for (let offset = -(chartDayCount - 1); offset <= 0; offset++) {
        const dk = shiftLocalDateKey(todayKey, offset);
        const entry = dayActivity.get(dk);
        const correct = entry ? entry.correct : 0;
        const wrong = entry ? entry.wrong : 0;
        chartDays.push({
            dateKey: dk,
            label: formatShortDateLabel(dk),
            correct,
            wrong,
            total: correct + wrong
        });
    }

    // Subject Mastery & Weakest Lessons
    const subjectMap = new Map();
    const weakLessonsPool = [];

    for (const mod of YEAR5_MODULES) {
        const sid = mod.subjectKey || mod.title;
        let subj = subjectMap.get(sid);
        if (!subj) {
            subj = {
                subjectId: sid,
                title: mod.title,
                total: 0,
                solved: 0,
                correct: 0,
                wrong: 0,
                attempts: 0,
                accuracy: null,
                byCat: {
                    rounds: { exists: false, total: 0, solved: 0, correct: 0, wrong: 0, accuracy: null },
                    ends: { exists: false, total: 0, solved: 0, correct: 0, wrong: 0, accuracy: null },
                    finals: { exists: false, total: 0, solved: 0, correct: 0, wrong: 0, accuracy: null }
                },
                lessons: []
            };
            subjectMap.set(sid, subj);
        }

        const catBucket = subj.byCat[mod.category];
        if (catBucket) catBucket.exists = true;

        const lessons = getParsedModuleLessons(mod);
        for (const l of lessons) {
            let lCorrect = 0;
            let lWrong = 0;
            let lAttempts = 0;
            for (const qid of l.qids) {
                const st = answered[qid];
                if (st === "correct") lCorrect++;
                else if (st === "wrong") lWrong++;
                const att = Number(attemptCounts[qid]) || 0;
                lAttempts += att > 0 ? att : (st ? 1 : 0);
            }
            const lSolved = lCorrect + lWrong;
            const lAcc = lSolved > 0 ? Math.round((lCorrect / lSolved) * 100) : null;

            subj.total += l.total;
            subj.solved += lSolved;
            subj.correct += lCorrect;
            subj.wrong += lWrong;
            subj.attempts += lAttempts;

            if (catBucket) {
                catBucket.total += l.total;
                catBucket.solved += lSolved;
                catBucket.correct += lCorrect;
                catBucket.wrong += lWrong;
            }

            const lessonStat = {
                mod,
                categoryLabel: CATEGORY_LABELS[mod.category] || mod.category,
                lessonId: l.lessonId,
                lessonLabel: l.lessonLabel,
                chapterLabel: l.chapterLabel,
                node: l.node,
                total: l.total,
                solved: lSolved,
                correct: lCorrect,
                wrong: lWrong,
                attempts: lAttempts,
                accuracy: lAcc
            };
            subj.lessons.push(lessonStat);

            if (lAttempts >= 10 && lAcc !== null && lAcc < 60) {
                weakLessonsPool.push(lessonStat);
            }
        }
    }

    const startedSubjects = [];
    const unstartedSubjects = [];
    for (const subj of subjectMap.values()) {
        subj.accuracy = subj.solved > 0 ? Math.round((subj.correct / subj.solved) * 100) : null;
        for (const catKey of ["rounds", "ends", "finals"]) {
            const b = subj.byCat[catKey];
            b.accuracy = b.solved > 0 ? Math.round((b.correct / b.solved) * 100) : null;
        }
        if (subj.solved > 0) startedSubjects.push(subj);
        else unstartedSubjects.push(subj);
    }

    startedSubjects.sort((a, b) => {
        const aQualified = a.attempts >= 10 ? 0 : 1;
        const bQualified = b.attempts >= 10 ? 0 : 1;
        if (aQualified !== bQualified) return aQualified - bQualified;
        const aAcc = a.accuracy ?? 101;
        const bAcc = b.accuracy ?? 101;
        if (aAcc !== bAcc) return aAcc - bAcc;
        if (b.wrong !== a.wrong) return b.wrong - a.wrong;
        return b.solved - a.solved;
    });

    weakLessonsPool.sort((a, b) => {
        if (a.accuracy !== b.accuracy) return a.accuracy - b.accuracy;
        if (b.wrong !== a.wrong) return b.wrong - a.wrong;
        return b.attempts - a.attempts;
    });
    const weakLessons = weakLessonsPool.slice(0, 5);

    const data = {
        range,
        kpi,
        streak: currentStreak,
        bestStreak: Math.max(currentStreak, bestStreak),
        todaySolved,
        goal,
        chartDays,
        startedSubjects,
        unstartedSubjects,
        weakLessons
    };

    statsSnapshotCache.sig = sig;
    statsSnapshotCache.data = data;
    return data;
}

function renderStatsKpis(snap) {
    const sumRow = document.getElementById("stats-summary-row");
    if (!sumRow) return;

    const { kpi, streak, bestStreak, todaySolved, goal } = snap;
    const accText = kpi.accuracy !== null ? `${kpi.accuracy}%` : "—";
    const accTier = getAccuracyTier(kpi.accuracy);
    const goalPct = Math.min(100, Math.round((todaySolved / goal) * 100));
    const goalSub = todaySolved >= goal ? "Daily goal reached" : `${goalPct}% of daily goal`;
    const solvedSub = kpi.solved > 0 ? `${kpi.correct} correct · ${kpi.wrong} wrong` : kpi.periodLabel;
    const accSub = kpi.solved > 0 ? `${kpi.correct} / ${kpi.solved} correct` : "No questions yet";

    sumRow.innerHTML = `
        <div class="stats-kpi-card">
            <div class="stats-kpi-label">Questions solved</div>
            <div class="stats-kpi-value">${kpi.solved}</div>
            <div class="stats-kpi-sub">${escapeHtml(solvedSub)}</div>
        </div>
        <div class="stats-kpi-card">
            <div class="stats-kpi-label">Accuracy</div>
            <div class="stats-kpi-value ${accTier}">${accText}</div>
            <div class="stats-kpi-sub">${escapeHtml(accSub)}</div>
        </div>
        <div class="stats-kpi-card">
            <div class="stats-kpi-label">
                <svg class="stats-kpi-icon is-flame" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c2 3 5 5 5 9a5 5 0 1 1-10 0c0-2 1-4 2-5 0 2 1.5 3 2.5 3-.5-2.5.5-5 .5-7z"></path></svg>
                <span>Streak</span>
            </div>
            <div class="stats-kpi-value">${streak} ${streak === 1 ? "day" : "days"}</div>
            <div class="stats-kpi-sub">best: ${bestStreak} ${bestStreak === 1 ? "day" : "days"}</div>
        </div>
        <div class="stats-kpi-card">
            <div class="stats-kpi-label">Study time</div>
            <div class="stats-kpi-value">${formatHoursMinutes(kpi.seconds)}</div>
            <div class="stats-kpi-sub">h:mm · ${escapeHtml(kpi.periodLabel)}</div>
        </div>
        <div class="stats-kpi-card">
            <div class="stats-kpi-label">Today / goal</div>
            <div class="stats-kpi-value">${todaySolved} / ${goal}</div>
            <div class="stats-kpi-bar" aria-hidden="true"><div class="stats-kpi-bar-fill" style="width: ${goalPct}%;"></div></div>
            <div class="stats-kpi-sub">${escapeHtml(goalSub)}</div>
        </div>
    `;
}

function buildRoundedTopBarPath(x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h);
    if (rad <= 0 || h <= 0) return `M${x},${y} h${w} v${h} h${-w} Z`;
    return `M${x},${y + rad} Q${x},${y} ${x + rad},${y} H${x + w - rad} Q${x + w},${y} ${x + w},${y + rad} V${y + h} H${x} Z`;
}

function renderStatsActivityChart(snap) {
    const wrap = document.getElementById("stats-chart-wrap");
    const subEl = document.getElementById("stats-chart-sub");
    if (!wrap) return;

    const days = snap.chartDays;
    if (subEl) {
        subEl.textContent = `Last ${days.length} days`;
    }

    const maxTotal = days.reduce((mx, d) => Math.max(mx, d.total), 0);
    if (maxTotal === 0) {
        wrap.innerHTML = `<p class="stats-chart-empty">No activity in the last ${days.length} days yet. Complete a session to see daily progress.</p>`;
        return;
    }

    const svgW = 760;
    const svgH = 210;
    const padL = 34;
    const padR = 12;
    const padT = 14;
    const padB = 28;
    const plotW = svgW - padL - padR;
    const plotH = svgH - padT - padB;
    const yMax = Math.max(4, Math.ceil(maxTotal / 4) * 4);
    const labelStep = days.length <= 14 ? 2 : 5;
    const colW = plotW / days.length;
    const barW = Math.max(8, Math.min(26, colW * 0.62));

    let gridSvg = "";
    for (let step = 0; step <= 4; step++) {
        const val = Math.round((yMax * step) / 4);
        const y = +(padT + plotH - (plotH * step) / 4).toFixed(1);
        gridSvg += `<line class="stats-chart-gridline" x1="${padL}" y1="${y}" x2="${svgW - padR}" y2="${y}"></line>`;
        gridSvg += `<text class="stats-chart-axis-text" x="${padL - 8}" y="${y + 4}" text-anchor="end">${val}</text>`;
    }

    let barsSvg = "";
    days.forEach((d, idx) => {
        const colX = padL + idx * colW;
        const barX = +(colX + (colW - barW) / 2).toFixed(1);
        const correctH = (d.correct / yMax) * plotH;
        const wrongH = (d.wrong / yMax) * plotH;
        const baseBottom = padT + plotH;

        let segSvg = "";
        if (d.correct > 0) {
            const cY = +(baseBottom - correctH).toFixed(1);
            const cH = +Math.max(2, correctH).toFixed(1);
            if (d.wrong === 0) {
                segSvg += `<path class="stats-bar-correct" d="${buildRoundedTopBarPath(barX, cY, barW, cH, 4)}"></path>`;
            } else {
                segSvg += `<rect class="stats-bar-correct" x="${barX}" y="${cY}" width="${barW}" height="${cH}"></rect>`;
            }
        }
        if (d.wrong > 0) {
            const wH = +Math.max(2, wrongH).toFixed(1);
            const wY = +(baseBottom - correctH - wrongH).toFixed(1);
            segSvg += `<path class="stats-bar-wrong" d="${buildRoundedTopBarPath(barX, wY, barW, wH, 4)}"></path>`;
        }

        const showLbl = idx === 0 || idx === days.length - 1 || idx % labelStep === 0;
        const xLbl = showLbl
            ? `<text class="stats-chart-axis-text" x="${+(colX + colW / 2).toFixed(1)}" y="${svgH - 8}" text-anchor="middle">${escapeHtml(d.label)}</text>`
            : "";

        barsSvg += `
            <g class="stats-bar-col" data-idx="${idx}" tabindex="0" role="button" aria-label="${escapeHtml(d.label)}: ${d.correct} correct, ${d.wrong} wrong">
                <rect class="stats-bar-hit" x="${+colX.toFixed(1)}" y="${padT}" width="${+colW.toFixed(1)}" height="${plotH}"></rect>
                ${segSvg}
                ${xLbl}
            </g>
        `;
    });

    wrap.innerHTML = `
        <div class="stats-chart-scroll">
            <svg class="stats-chart-svg" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="Daily correct and wrong questions bar chart">
                ${gridSvg}
                ${barsSvg}
            </svg>
        </div>
        <div class="stats-chart-tooltip tabular" id="stats-chart-tooltip" hidden></div>
    `;

    const tooltip = document.getElementById("stats-chart-tooltip");
    const cols = wrap.querySelectorAll(".stats-bar-col");
    const showTip = (idx) => {
        const d = days[idx];
        if (!d || !tooltip) return;
        cols.forEach((c, i) => c.classList.toggle("is-active", i === idx));
        tooltip.innerHTML = `<strong>${escapeHtml(d.label)}</strong> · <span class="fig-correct">${d.correct} correct</span> · <span class="fig-wrong">${d.wrong} wrong</span>`;
        tooltip.hidden = false;
    };
    const hideTip = () => {
        cols.forEach((c) => c.classList.remove("is-active"));
        if (tooltip) tooltip.hidden = true;
    };

    cols.forEach((col) => {
        const idx = parseInt(col.dataset.idx, 10);
        col.addEventListener("mouseenter", () => showTip(idx));
        col.addEventListener("focus", () => showTip(idx));
        col.addEventListener("click", () => showTip(idx));
        col.addEventListener("mouseleave", hideTip);
        col.addEventListener("blur", hideTip);
    });
}

function createSubjectMasteryCard(subj) {
    const card = document.createElement("div");
    card.className = "stats-subject-card";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "stats-subject-toggle";
    toggleBtn.setAttribute("aria-expanded", "false");

    const accPart = subj.accuracy !== null ? ` · ${subj.accuracy}%` : "";
    const top = document.createElement("div");
    top.className = "stats-subject-top";
    top.innerHTML = `<span class="stats-subject-name">${escapeHtml(subj.title)}</span>
                     <span class="stats-subject-summary tabular">${subj.solved} / ${subj.total}${accPart}</span>`;

    const barsWrap = document.createElement("div");
    barsWrap.className = "stats-cat-bars";

    for (const [catKey, catLabel] of [["rounds", "Rounds"], ["ends", "Ends"], ["finals", "Finals"]]) {
        const b = subj.byCat[catKey];
        const tier = b.exists ? getAccuracyTier(b.accuracy) : "is-none";
        const pctWidth = b.exists && b.accuracy !== null ? b.accuracy : 0;
        const valText = !b.exists ? "—" : (b.accuracy !== null ? `${b.accuracy}%` : "0%");

        const row = document.createElement("div");
        row.className = "stats-cat-row";
        row.innerHTML = `
            <span class="stats-cat-label">${catLabel}</span>
            <div class="stats-slim-track" aria-hidden="true"><div class="stats-slim-fill ${tier}" style="width: ${pctWidth}%;"></div></div>
            <span class="stats-cat-val tabular ${tier}">${valText}</span>
        `;
        barsWrap.appendChild(row);
    }

    toggleBtn.appendChild(top);
    toggleBtn.appendChild(barsWrap);
    card.appendChild(toggleBtn);

    if (subj.lessons.length > 0) {
        const lessonWrap = document.createElement("div");
        lessonWrap.className = "stats-lesson-list";
        lessonWrap.style.display = "none";

        subj.lessons.forEach((l) => {
            const tier = getAccuracyTier(l.accuracy);
            const pctWidth = l.accuracy !== null ? l.accuracy : 0;
            const accTxt = l.accuracy !== null ? `${l.accuracy}%` : "—";

            const lRow = document.createElement("div");
            lRow.className = "stats-lesson-row";
            lRow.innerHTML = `
                <div class="stats-lesson-name">${escapeHtml(l.lessonLabel)}<span class="stats-lesson-cat">${escapeHtml(l.categoryLabel)}</span></div>
                <div class="stats-lesson-meta tabular">
                    <span>${l.solved}/${l.total}</span>
                    <div class="stats-lesson-bar-wrap"><div class="stats-slim-track" aria-hidden="true"><div class="stats-slim-fill ${tier}" style="width: ${pctWidth}%;"></div></div></div>
                    <span class="acc-pill ${tier === "is-none" ? "" : tier}">${accTxt}</span>
                </div>
            `;
            lessonWrap.appendChild(lRow);
        });

        toggleBtn.addEventListener("click", () => {
            const isOpen = lessonWrap.style.display !== "none";
            lessonWrap.style.display = isOpen ? "none" : "flex";
            toggleBtn.setAttribute("aria-expanded", String(!isOpen));
        });

        card.appendChild(lessonWrap);
    }

    return card;
}

function renderStatsSubjectMastery(snap) {
    const listEl = document.getElementById("stats-subject-list");
    const unstartedDetails = document.getElementById("stats-unstarted-details");
    const unstartedSummary = document.getElementById("stats-unstarted-summary");
    const unstartedListEl = document.getElementById("stats-unstarted-list");
    if (!listEl) return;

    listEl.innerHTML = "";
    snap.startedSubjects.forEach((subj) => {
        listEl.appendChild(createSubjectMasteryCard(subj));
    });

    if (unstartedDetails && unstartedListEl && unstartedSummary) {
        unstartedListEl.innerHTML = "";
        if (snap.unstartedSubjects.length === 0) {
            unstartedDetails.style.display = "none";
        } else {
            unstartedDetails.style.display = "block";
            unstartedDetails.open = snap.startedSubjects.length === 0;
            unstartedSummary.textContent = `Not started subjects (${snap.unstartedSubjects.length})`;
            snap.unstartedSubjects.forEach((subj) => {
                unstartedListEl.appendChild(createSubjectMasteryCard(subj));
            });
        }
    }
}

function renderStatsWeakLessons(snap) {
    const weakListEl = document.getElementById("stats-weak-list");
    const weakEmptyEl = document.getElementById("stats-weak-empty");
    const weakBtn = document.getElementById("stats-weak-btn");
    if (!weakListEl || !weakEmptyEl || !weakBtn) return;

    weakListEl.innerHTML = "";
    const weak = snap.weakLessons;

    if (!weak.length) {
        weakBtn.style.display = "none";
        weakEmptyEl.textContent = snap.kpi.solved > 0 || snap.startedSubjects.length > 0
            ? "No weak lessons right now — no lessons with 10+ attempts under 60% accuracy."
            : "Solve at least 10 questions in a lesson to identify your weakest areas.";
        return;
    }

    weakBtn.style.display = "inline-flex";
    weakEmptyEl.textContent = "";
    weakBtn.onclick = () => startWeakLessonsSession(null, weak);

    weak.forEach((l) => {
        const tier = l.accuracy < 50 ? "is-low" : "is-mid";
        const row = document.createElement("div");
        row.className = "desk-row-card stats-weak-row";

        const left = document.createElement("div");
        const title = document.createElement("div");
        title.style.fontWeight = "600";
        title.textContent = l.lessonLabel;
        const meta = document.createElement("div");
        meta.className = "status-note tabular";
        meta.style.marginTop = "2px";
        meta.textContent = `${l.mod.title} · ${l.categoryLabel} · ${l.solved}/${l.total} solved · ${l.attempts} attempts`;
        left.appendChild(title);
        left.appendChild(meta);

        const right = document.createElement("div");
        right.className = "stats-weak-right";

        const barWrap = document.createElement("div");
        barWrap.className = "stats-weak-bar-wrap";
        barWrap.innerHTML = `<div class="stats-slim-track" aria-hidden="true"><div class="stats-slim-fill ${tier}" style="width: ${l.accuracy}%;"></div></div>`;

        const pill = document.createElement("span");
        pill.className = `acc-pill tabular ${tier}`;
        pill.textContent = `${l.accuracy}%`;

        const pBtn = document.createElement("button");
        pBtn.type = "button";
        pBtn.className = "flat-btn";
        pBtn.textContent = "Practice";
        pBtn.addEventListener("click", () => startWeakLessonsSession(l));

        right.appendChild(barWrap);
        right.appendChild(pill);
        right.appendChild(pBtn);
        row.appendChild(left);
        row.appendChild(right);
        weakListEl.appendChild(row);
    });
}

function renderStats() {
    const rangeTabs = document.getElementById("stats-range-tabs");
    const periodSub = document.getElementById("stats-period-sub");
    if (rangeTabs) {
        rangeTabs.querySelectorAll("[data-srange]").forEach((btn) => {
            const active = btn.dataset.srange === appState.statsRange;
            btn.classList.toggle("is-active", active);
            btn.setAttribute("aria-selected", String(active));
        });
    }

    const snap = computeStatsSnapshot(appState.statsRange);
    if (periodSub) {
        periodSub.textContent = `${snap.kpi.periodLabel} · updated live from your sessions`;
    }

    renderStatsKpis(snap);
    renderStatsActivityChart(snap);
    renderStatsSubjectMastery(snap);
    renderStatsWeakLessons(snap);
}

/* ---------------- Tools in Question Screen ---------------- */

function toggleQuestionFlag() {
    const sess = appState.session;
    if (!sess) return;
    if (!Array.isArray(sess.flagged)) {
        sess.flagged = new Array(sess.queue.length).fill(false);
    }
    sess.flagged[sess.index] = !sess.flagged[sess.index];
    saveActiveSessionDraft();
    updateToolsInPlace();
    updateMapButtonInPlace(sess.index);
}

function toggleQuestionFavorite() {
    const sess = appState.session;
    if (!sess) return;
    const q = sess.queue[sess.index];
    const modKey = q._moduleKey || sess.modKey;
    const favBtn = document.getElementById("tool-fav-btn");
    let turnedOn = false;
    if (appState.store.bookmarked[q._qid]) {
        delete appState.store.bookmarked[q._qid];
        if (favBtn) favBtn.classList.remove("is-just-fav");
    } else {
        turnedOn = true;
        appState.store.bookmarked[q._qid] = {
            moduleKey: modKey,
            q: q.q,
            o: q.o,
            a: q.correctIndex,
            explanation: q.explanation,
            chapter: q._chapter
        };
    }
    cloud.scheduleSync(appState.store);
    updateToolsInPlace();
    if (turnedOn && favBtn) {
        favBtn.classList.remove("is-just-fav");
        void favBtn.offsetWidth;
        favBtn.classList.add("is-just-fav");
    }
}

function saveQuestionNote() {
    const sess = appState.session;
    if (!sess) return;
    const q = sess.queue[sess.index];
    const modKey = q._moduleKey || sess.modKey;
    const txt = document.getElementById("note-input").value.trim();
    const st = document.getElementById("note-status");

    if (!txt) {
        delete appState.store.notes[q._qid];
        st.textContent = "Note cleared.";
    } else {
        appState.store.notes[q._qid] = {
            text: txt,
            moduleKey: modKey,
            q: q.q,
            o: q.o,
            a: q.correctIndex,
            explanation: q.explanation,
            chapter: q._chapter,
            updatedAt: Date.now()
        };
        st.textContent = "Note saved.";
    }
    cloud.scheduleSync(appState.store);
    updateToolsInPlace();
}

async function sendQuestionReport() {
    const sess = appState.session;
    if (!sess) return;
    const q = sess.queue[sess.index];
    const modKey = q._moduleKey || sess.modKey;
    const reason = document.getElementById("report-input").value.trim();
    const st = document.getElementById("report-status");

    if (!reason) {
        st.className = "status-note is-error";
        st.textContent = "Enter a brief description first.";
        return;
    }

    st.className = "status-note";
    st.textContent = "Sending...";
    try {
        await cloud.submitQuestionReport({
            moduleKey: modKey,
            questionId: q._qid,
            questionText: q.q,
            reason
        });
        st.className = "status-note is-ok";
        st.textContent = "Report sent.";
        setTimeout(() => document.getElementById("report-drawer").classList.remove("is-open"), 800);
    } catch (err) {
        st.className = "status-note is-error";
        st.textContent = (err && err.message) || "Could not send report.";
    }
}

/* ---------------- Misc Helpers & Event Binding ---------------- */

function escapeHtml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function applyTheme(theme) {
    const allowed = ["light", "charcoal", "black", "navy"];
    let t = theme;
    if (t === "dark" || t === "night") t = "charcoal";
    if (t === "day") t = "light";
    if (!allowed.includes(t)) t = "charcoal";
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("thegreatasm_theme", t);
    const sel = document.getElementById("theme-select");
    if (sel) sel.value = t;
}

function initFullscreenControl() {
    const fsBtn = document.getElementById("q-fullscreen-btn");
    const fsIcon = document.getElementById("q-fs-icon");
    const fsMsg = document.getElementById("q-fs-msg");
    if (!fsBtn || !fsIcon) return;

    const rootEl = document.documentElement;
    const canRequest = Boolean(rootEl.requestFullscreen || rootEl.webkitRequestFullscreen);
    if (!canRequest) {
        fsBtn.style.display = "none";
        return;
    }

    const showFsError = (msg) => {
        if (!fsMsg) return;
        fsMsg.textContent = msg;
        fsMsg.style.display = "block";
        setTimeout(() => {
            fsMsg.style.display = "none";
        }, 3500);
    };

    const syncFsState = () => {
        const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
        fsBtn.setAttribute("aria-label", active ? "Exit full screen" : "Enter full screen");
        fsBtn.setAttribute("title", active ? "Exit full screen" : "Enter full screen");
        fsIcon.innerHTML = active
            ? `<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"></path>`
            : `<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"></path>`;
    };

    fsBtn.addEventListener("click", () => {
        const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
        try {
            if (!active) {
                const req = rootEl.requestFullscreen
                    ? rootEl.requestFullscreen()
                    : rootEl.webkitRequestFullscreen();
                if (req && typeof req.catch === "function") {
                    req.catch(() => showFsError("Full screen isn't available in this browser"));
                }
            } else {
                const exit = document.exitFullscreen
                    ? document.exitFullscreen()
                    : (document.webkitExitFullscreen ? document.webkitExitFullscreen() : null);
                if (exit && typeof exit.catch === "function") {
                    exit.catch(() => showFsError("Full screen isn't available in this browser"));
                }
            }
        } catch (_) {
            showFsError("Full screen isn't available in this browser");
        }
    });

    document.addEventListener("fullscreenchange", syncFsState);
    document.addEventListener("webkitfullscreenchange", syncFsState);
    syncFsState();
}

function bindEvents() {
    initFullscreenControl();
    const currentTheme = document.documentElement.getAttribute("data-theme") || "charcoal";
    const themeSel = document.getElementById("theme-select");
    if (themeSel) {
        themeSel.value = ["light", "charcoal", "black", "navy"].includes(currentTheme) ? currentTheme : "charcoal";
        themeSel.addEventListener("change", (e) => applyTheme(e.target.value));
    }

    document.getElementById("brand-home-btn").addEventListener("click", () => navigateTo("home"));
    document.querySelectorAll("#main-nav .text-link").forEach((btn) => {
        btn.addEventListener("click", () => navigateTo(btn.dataset.nav));
    });

    document.getElementById("topbar-signin-btn").addEventListener("click", handleGoogleSignIn);
    document.getElementById("panel-google-btn").addEventListener("click", handleGoogleSignIn);
    const loginGoogleBtn = document.getElementById("login-google-btn");
    if (loginGoogleBtn) loginGoogleBtn.addEventListener("click", handleGoogleSignIn);
    document.getElementById("topbar-signout-btn").addEventListener("click", () => cloud.signOutUser());

    const dismissAuth = () => {
        sessionStorage.setItem("solvey_dismiss_auth", "1");
        document.getElementById("auth-prompt-panel").style.display = "none";
    };
    const continueLocalBtn = document.getElementById("continue-local-btn");
    if (continueLocalBtn) continueLocalBtn.addEventListener("click", dismissAuth);
    const dismissAuthBtn = document.getElementById("dismiss-auth-btn");
    if (dismissAuthBtn) dismissAuthBtn.addEventListener("click", dismissAuth);
    document.getElementById("dismiss-cfg-btn").addEventListener("click", () => {
        document.getElementById("firebase-setup-panel").style.display = "none";
    });
    document.getElementById("save-cfg-btn").addEventListener("click", () => {
        const parsed = parseRawConfigSnippet(document.getElementById("cfg-raw-input").value);
        const st = document.getElementById("cfg-status");
        if (!parsed) {
            st.className = "status-note is-error";
            st.textContent = "Could not parse apiKey and appId.";
            return;
        }
        saveFirebaseConfigOverride(parsed);
        st.className = "status-note is-ok";
        st.textContent = "Saved. Reloading...";
        setTimeout(() => window.location.reload(), 400);
    });

    // Screen 1 controls
    document.getElementById("home-search-input").addEventListener("input", (e) => {
        appState.search = e.target.value;
        renderHome();
    });

    // Study tracker controls
    const goalEditBtn = document.getElementById("tracker-goal-edit-btn");
    const goalEditor = document.getElementById("tracker-goal-editor");
    const goalInput = document.getElementById("tracker-goal-input");
    const goalSaveBtn = document.getElementById("tracker-goal-save-btn");
    if (goalEditBtn && goalEditor && goalInput && goalSaveBtn) {
        goalEditBtn.addEventListener("click", () => {
            const open = goalEditor.style.display === "none";
            goalEditor.style.display = open ? "flex" : "none";
            if (open) goalInput.focus();
        });
        const saveGoal = () => {
            const val = Math.max(1, Math.min(500, parseInt(goalInput.value, 10) || 30));
            appState.store.dailyGoal = val;
            goalEditor.style.display = "none";
            cloud.scheduleSync(appState.store);
            renderStudyTracker();
        };
        goalSaveBtn.addEventListener("click", saveGoal);
        goalInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") saveGoal();
        });
    }

    const examEditBtn = document.getElementById("tracker-exam-edit-btn");
    const examEditor = document.getElementById("tracker-exam-editor");
    const examInput = document.getElementById("tracker-exam-input");
    const examClearBtn = document.getElementById("tracker-exam-clear-btn");
    if (examEditBtn && examEditor && examInput && examClearBtn) {
        examEditBtn.addEventListener("click", () => {
            const open = examEditor.style.display === "none";
            examEditor.style.display = open ? "flex" : "none";
            if (open) examInput.focus();
        });
        examInput.addEventListener("change", () => {
            appState.store.examDate = examInput.value || "";
            examEditor.style.display = "none";
            cloud.scheduleSync(appState.store);
            renderStudyTracker();
        });
        examClearBtn.addEventListener("click", () => {
            appState.store.examDate = "";
            examInput.value = "";
            examEditor.style.display = "none";
            cloud.scheduleSync(appState.store);
            renderStudyTracker();
        });
    }

    const homeWeakBtn = document.getElementById("home-weak-btn");
    if (homeWeakBtn) homeWeakBtn.addEventListener("click", () => startWeakLessonsSession());
    const statsWeakBtn = document.getElementById("stats-weak-btn");
    if (statsWeakBtn) statsWeakBtn.addEventListener("click", () => startWeakLessonsSession());

    // Screen 2 controls
    document.getElementById("setup-back-btn").addEventListener("click", () => navigateTo("home"));
    document.getElementById("lesson-search-input").addEventListener("input", (e) => {
        if (!appState.setup) return;
        appState.setup.search = e.target.value;
        renderSetupLessons();
    });
    document.getElementById("lessons-select-all-btn").addEventListener("click", () => {
        if (!appState.setup) return;
        const { allSubIds, selectedLessons } = appState.setup;
        if (selectedLessons.size === allSubIds.length) selectedLessons.clear();
        else allSubIds.forEach((id) => selectedLessons.add(id));
        renderSetupLessons();
    });

    const bindSegGroup = (id, key, afterFn) => {
        document.querySelectorAll(`#${id} .seg-btn`).forEach((btn) => {
            btn.addEventListener("click", () => {
                if (!appState.setup) return;
                appState.setup.settings[key] = btn.dataset.val;
                if (key === "timerType") {
                    appState.setup.settings.timerValue = btn.dataset.val === "per_question" ? 60 : 20;
                }
                syncSetupControlsToUI();
                if (afterFn) afterFn();
            });
        });
    };
    bindSegGroup("setup-source-group", "source", renderSetupLessons);
    bindSegGroup("setup-count-group", "countType");
    bindSegGroup("setup-order-group", "order");
    bindSegGroup("setup-mode-group", "mode");
    bindSegGroup("setup-timer-group", "timerType");

    document.getElementById("setup-custom-count-input").addEventListener("input", (e) => {
        if (!appState.setup) return;
        appState.setup.settings.customCount = parseInt(e.target.value, 10) || 10;
        updateSetupOneLineSummary();
    });
    document.getElementById("setup-timer-input").addEventListener("input", (e) => {
        if (!appState.setup) return;
        appState.setup.settings.timerValue = Math.max(5, parseInt(e.target.value, 10) || 60);
        updateSetupOneLineSummary();
    });
    document.getElementById("setup-shuffle-options").addEventListener("change", (e) => {
        if (!appState.setup) return;
        appState.setup.settings.shuffleOptions = e.target.checked;
    });
    document.getElementById("save-preset-btn").addEventListener("click", saveCurrentPreset);
    document.getElementById("start-session-btn").addEventListener("click", () => startConfiguredSession());

    // Screen 3 controls
    document.getElementById("q-map-toggle-btn").addEventListener("click", () => {
        document.getElementById("qmap-drawer").classList.toggle("is-open");
    });
    document.getElementById("q-pause-btn").addEventListener("click", pauseActiveSession);
    document.getElementById("q-finish-btn").addEventListener("click", requestFinishSession);
    document.getElementById("q-prev-btn").addEventListener("click", () => {
        if (appState.session && appState.session.index > 0) {
            jumpToQuestion(appState.session.index - 1);
        }
    });
    const skipBtn = document.getElementById("q-skip-btn");
    if (skipBtn) skipBtn.addEventListener("click", skipCurrentQuestion);
    document.getElementById("q-next-btn").addEventListener("click", handleNextAction);

    const reviewBtn = document.getElementById("tool-review-btn");
    if (reviewBtn) reviewBtn.addEventListener("click", toggleQuestionFlag);
    document.getElementById("tool-fav-btn").addEventListener("click", toggleQuestionFavorite);
    document.getElementById("tool-note-btn").addEventListener("click", () => {
        const drawer = document.getElementById("note-drawer");
        document.getElementById("report-drawer").classList.remove("is-open");
        const isOpen = drawer.classList.toggle("is-open");
        if (isOpen && appState.session) {
            const q = appState.session.queue[appState.session.index];
            const saved = appState.store.notes[q._qid];
            document.getElementById("note-input").value = saved ? saved.text : "";
            document.getElementById("note-status").textContent = "";
        }
    });
    document.getElementById("close-note-btn").addEventListener("click", () => {
        document.getElementById("note-drawer").classList.remove("is-open");
    });
    document.getElementById("save-note-btn").addEventListener("click", saveQuestionNote);

    document.getElementById("tool-report-btn").addEventListener("click", () => {
        const drawer = document.getElementById("report-drawer");
        document.getElementById("note-drawer").classList.remove("is-open");
        const isOpen = drawer.classList.toggle("is-open");
        if (isOpen) {
            document.getElementById("report-input").value = "";
            document.getElementById("report-status").textContent = "";
        }
    });
    document.getElementById("close-report-btn").addEventListener("click", () => {
        document.getElementById("report-drawer").classList.remove("is-open");
    });
    document.getElementById("send-report-btn").addEventListener("click", sendQuestionReport);

    // Finish confirm modal
    const finishModal = document.getElementById("finish-confirm-modal");
    const finishCancelBtn = document.getElementById("finish-cancel-btn");
    const finishConfirmBtn = document.getElementById("finish-confirm-btn");
    const finishReviewSkippedBtn = document.getElementById("finish-review-skipped-btn");
    const finishJumpBtn = document.getElementById("finish-jump-flagged-btn");
    if (finishModal && finishCancelBtn && finishConfirmBtn) {
        finishCancelBtn.addEventListener("click", closeFinishModal);
        finishConfirmBtn.addEventListener("click", finishActiveSession);
        if (finishReviewSkippedBtn) {
            finishReviewSkippedBtn.addEventListener("click", startReviewSkippedFlow);
        }
        finishModal.addEventListener("click", (e) => {
            if (e.target === finishModal) closeFinishModal();
        });
        if (finishJumpBtn) {
            finishJumpBtn.addEventListener("click", () => {
                const sess = appState.session;
                closeFinishModal();
                if (!sess || !Array.isArray(sess.flagged)) return;
                const firstFlagged = sess.flagged.findIndex(Boolean);
                if (firstFlagged >= 0) jumpToQuestion(firstFlagged);
            });
        }
    }

    // Image tap-to-zoom
    const qImgEl = document.getElementById("q-img");
    const zoomModal = document.getElementById("img-zoom-modal");
    const zoomImg = document.getElementById("img-zoom-img");
    const zoomStage = document.getElementById("img-zoom-stage");
    const zoomCloseBtn = document.getElementById("img-zoom-close-btn");
    if (qImgEl) {
        qImgEl.addEventListener("click", openImageZoom);
        qImgEl.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openImageZoom();
            }
        });
    }
    if (zoomModal && zoomImg && zoomCloseBtn) {
        zoomCloseBtn.addEventListener("click", closeImageZoom);
        zoomImg.addEventListener("click", (e) => {
            e.stopPropagation();
            zoomImg.classList.toggle("is-zoomed");
        });
        zoomModal.addEventListener("click", (e) => {
            if (e.target === zoomModal || e.target === zoomStage) closeImageZoom();
        });
    }

    // Mobile swipe left/right for Next/Prev
    const qCardEl = document.getElementById("question-card");
    if (qCardEl) {
        let touchStartX = 0;
        let touchStartY = 0;
        let touchStartTime = 0;
        let touchValid = false;

        qCardEl.addEventListener("touchstart", (e) => {
            if (!appState.session || e.touches.length !== 1) {
                touchValid = false;
                return;
            }
            const t = e.target;
            if (t && t.closest && t.closest("textarea, input, select, .inline-drawer")) {
                touchValid = false;
                return;
            }
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            touchStartTime = Date.now();
            touchValid = true;
        }, { passive: true });

        qCardEl.addEventListener("touchend", (e) => {
            if (!touchValid || !appState.session || e.changedTouches.length !== 1) return;
            touchValid = false;
            if ((finishModal && !finishModal.hidden) || (zoomModal && !zoomModal.hidden)) return;
            const sel = window.getSelection ? String(window.getSelection()) : "";
            if (sel) return;

            const dx = e.changedTouches[0].clientX - touchStartX;
            const dy = e.changedTouches[0].clientY - touchStartY;
            const dt = Date.now() - touchStartTime;
            if (dt > 600 || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.6) return;

            if (dx < 0) {
                handleNextAction();
            } else if (appState.session.index > 0) {
                jumpToQuestion(appState.session.index - 1);
            }
        }, { passive: true });
    }

    // Keyboard: 1-8 / A-H to pick (or strike in strike mode), S to strike, F to favorite, M to review, Enter/Space for Next
    document.addEventListener("keydown", (e) => {
        if (zoomModal && !zoomModal.hidden) {
            if (e.key === "Escape") {
                e.preventDefault();
                closeImageZoom();
            }
            return;
        }
        if (finishModal && !finishModal.hidden) {
            if (e.key === "Escape") {
                e.preventDefault();
                closeFinishModal();
            }
            return;
        }

        if (!appState.session) return;
        const active = document.activeElement;
        const tag = active && active.tagName;
        if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;

        const sess = appState.session;
        const keyLower = e.key.toLowerCase();

        if (e.key === "Escape") {
            if (sess.strikeMode) {
                sess.strikeMode = false;
                updateStrikeModeUI();
            } else {
                document.getElementById("note-drawer").classList.remove("is-open");
                document.getElementById("report-drawer").classList.remove("is-open");
                document.getElementById("qmap-drawer").classList.remove("is-open");
            }
            return;
        }

        if (/^[1-8]$/.test(e.key)) {
            const idx = parseInt(e.key, 10) - 1;
            if (sess.strikeMode) {
                if (idx < sess.queue[sess.index].o.length) toggleStrikeOption(idx);
            } else {
                const btn = document.querySelector(`#q-options-list .option-btn[data-index="${idx}"]`);
                if (btn && !btn.disabled) btn.click();
            }
            return;
        }

        if (/^[a-h]$/.test(keyLower)) {
            const idx = keyLower.charCodeAt(0) - 97;
            if (idx < sess.queue[sess.index].o.length) {
                if (sess.strikeMode) {
                    toggleStrikeOption(idx);
                } else {
                    const btn = document.querySelector(`#q-options-list .option-btn[data-index="${idx}"]`);
                    if (btn && !btn.disabled) btn.click();
                }
            }
            return;
        }

        if (keyLower === "s") {
            e.preventDefault();
            if (active && active.classList && active.classList.contains("option-btn")) {
                const idx = parseInt(active.dataset.index, 10);
                if (!Number.isNaN(idx)) toggleStrikeOption(idx);
            } else {
                sess.strikeMode = !sess.strikeMode;
                updateStrikeModeUI();
            }
            return;
        }

        if (keyLower === "f") {
            e.preventDefault();
            toggleQuestionFavorite();
            return;
        }

        if (keyLower === "m") {
            e.preventDefault();
            toggleQuestionFlag();
            return;
        }

        if (e.key === "Enter" || e.key === " ") {
            const isSecondaryBtn = active && active.closest && (
                active.closest(".tools-row") ||
                active.closest(".q-top-right") ||
                active.closest("#qmap-drawer") ||
                active.closest(".inline-drawer") ||
                active.id === "q-prev-btn" ||
                active.id === "q-img" ||
                active.classList.contains("option-strike-btn")
            );
            if (isSecondaryBtn) return;
            e.preventDefault();
            handleNextAction();
            return;
        }

        if (e.key === "ArrowRight") {
            e.preventDefault();
            handleNextAction();
        } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            if (sess.index > 0) document.getElementById("q-prev-btn").click();
        }
    });

    // Screen 4 controls
    const resReviewBtn = document.getElementById("res-review-btn");
    if (resReviewBtn) {
        resReviewBtn.addEventListener("click", () => {
            const sec = document.getElementById("res-review-section");
            if (sec) {
                const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
                sec.scrollIntoView({ behavior: prefersReduced ? "auto" : "smooth", block: "start" });
            }
        });
    }
    document.querySelectorAll("#res-filter-tabs .filter-chip").forEach((btn) => {
        btn.addEventListener("click", () => {
            document.querySelectorAll("#res-filter-tabs .filter-chip").forEach((b) => b.classList.remove("is-active"));
            btn.classList.add("is-active");
            appState.resultsFilter = btn.dataset.rfilter;
            renderResultsReviewList();
        });
    });
    document.getElementById("res-home-btn").addEventListener("click", () => navigateTo("home"));
    document.getElementById("res-retry-mistakes-btn").addEventListener("click", () => {
        const rec = appState.results;
        if (!rec) return;
        const missed = rec.queue.filter((q, idx) => rec.answers[idx] !== null && rec.answers[idx] !== q.correctIndex);
        if (!missed.length) return;
        const mod = YEAR5_MODULES.find((m) => m.key === rec.modKey) || YEAR5_MODULES[0];
        appState.setup = { mod, settings: { ...rec.settings } };
        startConfiguredSession(missed);
    });
    document.getElementById("res-same-settings-btn").addEventListener("click", () => {
        const rec = appState.results;
        if (!rec) return;
        if (rec.modKey === "weak_lessons") {
            startWeakLessonsSession();
            return;
        }
        const mod = YEAR5_MODULES.find((m) => m.key === rec.modKey);
        if (mod) openSessionSetup(mod, { ...rec.settings });
    });

    // Screen 5 controls
    document.getElementById("clear-history-btn").addEventListener("click", () => {
        appState.store.history = [];
        appState.storeVersion++;
        cloud.scheduleSync(appState.store);
        renderHistory();
    });
    const statsRangeTabs = document.getElementById("stats-range-tabs");
    if (statsRangeTabs) {
        statsRangeTabs.addEventListener("click", (e) => {
            const btn = e.target.closest("[data-srange]");
            if (!btn) return;
            const nextRange = btn.dataset.srange;
            if (nextRange !== "7d" && nextRange !== "30d" && nextRange !== "all") return;
            appState.statsRange = nextRange;
            const uid = getCurrentUid();
            if (uid) {
                try {
                    localStorage.setItem(`${STATS_RANGE_STORAGE_KEY}_${uid}`, nextRange);
                } catch (_) {}
            }
            renderStats();
        });
    }
    document.getElementById("fav-search-input").addEventListener("input", renderFavorites);
    document.getElementById("fav-subject-filter").addEventListener("change", renderFavorites);
    const mistakesBackBtn = document.getElementById("mistakes-back-btn");
    if (mistakesBackBtn) {
        mistakesBackBtn.addEventListener("click", () => {
            appState.mistakesSubject = null;
            appState.mistakesCategory = "all";
            renderMistakes();
        });
    }
    const mistakesCatTabs = document.getElementById("mistakes-cat-tabs");
    if (mistakesCatTabs) {
        mistakesCatTabs.addEventListener("click", (e) => {
            const btn = e.target.closest("[data-mcat]");
            if (!btn) return;
            appState.mistakesCategory = btn.dataset.mcat || "all";
            renderMistakes();
        });
    }
    const mistakesEmptyHomeBtn = document.getElementById("mistakes-empty-home-btn");
    if (mistakesEmptyHomeBtn) {
        mistakesEmptyHomeBtn.addEventListener("click", () => navigateTo("home"));
    }

    // Live sync from Uploader
    try {
        const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
        ch.onmessage = async (ev) => {
            const msg = ev.data;
            if (msg && msg.type === "MODULE_UPDATED" && msg.docId) {
                const mod = YEAR5_MODULES.find((m) => m.docId === msg.docId);
                const cached = await getIDBCache(msg.docId);
                if (mod && cached && cached.data) {
                    appState.modulesCache[mod.key] = cached.data;
                    renderHome();
                }
            }
        };
    } catch (_) { }
    window.addEventListener("beforeunload", saveActiveSessionDraft);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden && appState.session) saveActiveSessionDraft();
    });
}

appState.initialDeepLink = captureInitialDeepLink();
bindEvents();
cloud.init().then(() => {
    updateAuthUI();
    if (isUserSignedIn() && !appState.modulesPreloaded) {
        preloadAllModules();
    }
});
