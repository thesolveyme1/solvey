import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
    getAuth,
    GoogleAuthProvider,
    setPersistence,
    browserLocalPersistence,
    signInWithPopup,
    signInWithRedirect,
    getRedirectResult,
    signOut,
    onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
    getFirestore,
    doc,
    getDoc,
    addDoc,
    collection,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

import { getFirebaseConfig, isFirebaseConfigured } from "./firebase-config.js";
import {
    loadFallbackModuleData,
    getIDBCache,
    setIDBCache,
    mergeChunkObjects
} from "./data-catalog.js";

const STORAGE_KEY = "solvey_desk_state_v1";
const LEGACY_MIGRATED_KEY = "solvey_legacy_migrated_v1";

export function defaultUserData() {
    return {
        answered: {},         // { qId: 'correct' | 'wrong' }
        wrongAnswers: {},     // { qId: { chosenIndex, chosenText, moduleKey, updatedAt } }
        wrongCounts: {},      // { qId: number }
        attemptCounts: {},    // { qId: number }
        bookmarked: {},       // { qId: { moduleKey, q, o, a, explanation, chapter } | true }
        notes: {},            // { qId: { text, moduleKey, q, o, a, explanation, chapter, updatedAt } }
        presets: [],          // [{ id, name, settings }]
        pendingSessions: [],  // [{ id, modKey, settings, queue, answers, struck, flagged, index, elapsedSec, qTimeLeft, sessionTimeLeft, savedAt }]
        history: [],          // [{ id, modKey, modTitle, settings, queue, answers, correct, wrong, skipped, durationSec, finishedAt }]
        totalSeconds: 0,
        dailyGoal: 30,        // daily question goal
        dailyLog: {},         // { "YYYY-MM-DD": number }
        examDate: "",         // "YYYY-MM-DD"
        lastStudy: null       // { modKey, modTitle, category, updatedAt }
    };
}

export function getUserStorageKey(uid) {
    return uid ? `${STORAGE_KEY}_${uid}` : null;
}

export function loadLocalStore(uid = null) {
    if (!uid) return defaultUserData();
    try {
        const userKey = getUserStorageKey(uid);
        let raw = localStorage.getItem(userKey);
        if (!raw) {
            const legacy = localStorage.getItem(STORAGE_KEY);
            const alreadyMigrated = localStorage.getItem(LEGACY_MIGRATED_KEY);
            if (legacy && !alreadyMigrated) {
                localStorage.setItem(userKey, legacy);
                localStorage.setItem(LEGACY_MIGRATED_KEY, uid);
                raw = legacy;
            }
        }
        if (raw) {
            const parsed = JSON.parse(raw);
            return Object.assign(defaultUserData(), parsed || {});
        }
    } catch (_) {}
    return defaultUserData();
}

export function saveLocalStore(data, uid = null) {
    if (!uid) return;
    try {
        localStorage.setItem(getUserStorageKey(uid), JSON.stringify(data));
    } catch (_) {}
}

export function createCloudBridge({ onUserChanged }) {
    const bridge = {
        ready: false,
        authResolved: false,
        auth: null,
        db: null,
        user: null,
        cloudMetadata: null
    };

    async function init() {
        const cfg = getFirebaseConfig();
        if (!isFirebaseConfigured(cfg)) {
            bridge.ready = false;
            bridge.authResolved = true;
            if (onUserChanged) onUserChanged(null);
            return false;
        }
        try {
            const app = initializeApp(cfg);
            bridge.auth = getAuth(app);
            bridge.db = getFirestore(app);
            bridge.ready = true;

            try {
                await setPersistence(bridge.auth, browserLocalPersistence);
            } catch (_) {}

            try {
                await getRedirectResult(bridge.auth);
            } catch (_) {}

            onAuthStateChanged(bridge.auth, (user) => {
                bridge.user = user || null;
                bridge.authResolved = true;
                if (onUserChanged) onUserChanged(bridge.user);
            });

            return true;
        } catch (err) {
            console.warn("Firebase init error:", err);
            bridge.authResolved = true;
            if (onUserChanged) onUserChanged(null);
            return false;
        }
    }

    async function signInGoogle() {
        if (!bridge.ready || !bridge.auth) throw new Error("Google sign-in is not configured yet.");
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: "select_account" });
        try {
            return await signInWithPopup(bridge.auth, provider);
        } catch (err) {
            if (err && (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment")) {
                await signInWithRedirect(bridge.auth, provider);
                return null;
            }
            throw err;
        }
    }

    async function signOutUser() {
        if (bridge.auth) await signOut(bridge.auth);
    }

    function scheduleSync(storeData) {
        if (!bridge.user || !bridge.user.uid) return;
        saveLocalStore(storeData, bridge.user.uid);
    }

    async function submitQuestionReport(payload) {
        if (!bridge.ready || !bridge.db) throw new Error("Firebase is not connected.");
        await addDoc(collection(bridge.db, "reports"), {
            ...payload,
            userUid: bridge.user ? bridge.user.uid : null,
            userEmail: bridge.user ? bridge.user.email : null,
            createdAt: serverTimestamp()
        });
    }

    async function loadModuleTree(mod, modulesCache, cloudChecked) {
        const remoteTs = bridge.cloudMetadata ? bridge.cloudMetadata[`${mod.docId}_updatedAt`] : 0;
        const idbEntry = await getIDBCache(mod.docId);

        if (idbEntry && idbEntry.data && (!remoteTs || (idbEntry.updatedAt && idbEntry.updatedAt >= remoteTs))) {
            modulesCache[mod.key] = idbEntry.data;
            return idbEntry.data;
        }

        if (bridge.ready && bridge.db && !cloudChecked[mod.key]) {
            cloudChecked[mod.key] = true;
            try {
                const snap = await getDoc(doc(bridge.db, "content", mod.docId));
                if (snap.exists()) {
                    let data = snap.data();
                    if (data && data._isChunked && data._chunkCount > 1) {
                        const parts = [];
                        for (let i = 1; i < data._chunkCount; i++) {
                            parts.push(getDoc(doc(bridge.db, "content", `${mod.docId}_chunk_${i}`)));
                        }
                        const resolved = await Promise.all(parts);
                        let merged = Object.assign({}, data);
                        delete merged._isChunked;
                        delete merged._chunkCount;
                        delete merged._updatedAt;
                        for (const cs of resolved) {
                            if (cs.exists()) merged = mergeChunkObjects(merged, cs.data());
                        }
                        data = merged;
                    } else if (data) {
                        const clean = Object.assign({}, data);
                        delete clean._updatedAt;
                        data = clean;
                    }
                    if (data && Object.keys(data).length > 0) {
                        modulesCache[mod.key] = data;
                        await setIDBCache(mod.docId, { data, updatedAt: remoteTs || Date.now() });
                        return data;
                    }
                }
            } catch (err) {
                console.warn(`Firestore load error for ${mod.docId}:`, err);
            }
        }

        if (modulesCache[mod.key]) return modulesCache[mod.key];
        const fallback = await loadFallbackModuleData(mod);
        if (fallback) {
            modulesCache[mod.key] = fallback;
            return fallback;
        }
        return null;
    }

    return {
        bridge,
        init,
        signInGoogle,
        signOutUser,
        scheduleSync,
        submitQuestionReport,
        loadModuleTree
    };
}

export function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(rem)}` : `${pad(mins)}:${pad(rem)}`;
}
